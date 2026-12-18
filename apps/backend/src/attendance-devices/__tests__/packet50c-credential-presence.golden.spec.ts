import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { AttendanceDevicesService } from '../attendance-devices.service';

/**
 * Golden twin-path + sentinel, packet50-C (flag OFF in
 * prod): tenant A = Prisma create/update/delete (exact
 * pre-packet legs), tenant B = Drizzle presence/write-only
 * ('attendance-devices.credential-presence', Prisma
 * booby-trapped), tenant C = isolation with its own
 * sentinel. Same scenario sequence both paths: responses
 * match modulo id/tenant/timestamps and the pinned
 * credential slot (A strips it on create/update and
 * returns ciphertext on delete; B returns hasCredentials
 * and never the value). No sentinel may appear in any
 * B/C result or log line; the stored ciphertext is
 * verified owner-side only.
 *
 * Run: PACKET50C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet50c-credential-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET50C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-50C-SECRET';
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
  'attendance-devices.credential-presence': {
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
          DRIZZLE_CLOSURES: 'attendance-devices.credential-presence',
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
  credentialsEncrypted: string | null,
) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "AttendanceDevice" (id,name,"deviceType","connectionMethod",host,port,enabled,"syncStatus","credentialsEncrypted","createdById","createdAt","updatedAt")
     VALUES ($1,'Gate','ZKTeco','API','10.0.0.9',4370,true,'IDLE',$2,'user-1',$3,$3)
     ON CONFLICT (id) DO UPDATE SET "credentialsEncrypted" = EXCLUDED."credentialsEncrypted"`,
    [id, credentialsEncrypted, W],
  );
}

/** Response modulo id/tenant/timestamps + credential slot. */
function normalized(row: Record<string, unknown>) {
  const {
    id: _id,
    tenantId: _t,
    createdAt: _c,
    updatedAt: _u,
    credentialsEncrypted: _secret,
    hasCredentials: _presence,
    ...rest
  } = row;
  return JSON.parse(JSON.stringify(rest));
}

/** Twin assertion: B matches A, sentinel absent from B + logs. */
async function twin<T extends Record<string, unknown>>(
  runA: () => Promise<T>,
  runB: () => Promise<T>,
) {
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
    expect(normalized(b)).toEqual(normalized(a));
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
    return { a, b };
  } finally {
    spies.forEach((s) => s.mockRestore());
    expect(logLines.join('\n')).not.toContain(SENTINEL);
  }
}

describeGolden('packet50-C credential-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet50c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seed(TENANT_C, 'dev-c', `enc:${SENTINEL}-C`);
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet50c',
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
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });

  it('create with/without credentials: twin shape, presence, stored ciphertext', async () => {
    const withCred = await twin(
      () =>
        serviceA().createDevice(
          {
            name: 'Gate',
            deviceType: 'ZKTeco',
            host: '10.0.0.9',
            port: 4370,
            enabled: true,
            credentialsEncrypted: SENTINEL,
          } as never,
          'user-1',
        ),
      () =>
        serviceB().createDevice(
          {
            name: 'Gate',
            deviceType: 'ZKTeco',
            host: '10.0.0.9',
            port: 4370,
            enabled: true,
            credentialsEncrypted: SENTINEL,
          } as never,
          'user-1',
        ),
    );
    expect(withCred.a.credentialsEncrypted).toBeUndefined();
    expect(withCred.b.hasCredentials).toBe(true);
    expect(withCred.b.credentialsEncrypted).toBeUndefined();
    // Ciphertext landed owner-side on B, never in the result.
    const stored = await ownerQuery(
      TENANT_B,
      `SELECT "credentialsEncrypted" AS v FROM "AttendanceDevice" WHERE id = $1`,
      [withCred.b.id],
    );
    expect(stored.rows[0].v).toBe(`enc:${SENTINEL}`);

    const without = await twin(
      () =>
        serviceA().createDevice(
          { name: 'Lobby', deviceType: 'ZKTeco' } as never,
          'user-1',
        ),
      () =>
        serviceB().createDevice(
          { name: 'Lobby', deviceType: 'ZKTeco' } as never,
          'user-1',
        ),
    );
    expect(without.b.hasCredentials).toBe(false);
  }, 60_000);

  it('update seeded sentinel device: twin shape, secret untouched in DB', async () => {
    await seed(TENANT_A, 'dev-a', `enc:${SENTINEL}`);
    await seed(TENANT_B, 'dev-b', `enc:${SENTINEL}`);
    const { a, b } = await twin(
      () =>
        serviceA().updateDevice('dev-a', {
          name: 'Gate 2',
          credentialsEncrypted: 'rotation-attempt',
        }),
      () =>
        serviceB().updateDevice('dev-b', {
          name: 'Gate 2',
          credentialsEncrypted: 'rotation-attempt',
        }),
    );
    expect(a.credentialsEncrypted).toBeUndefined();
    expect(b.hasCredentials).toBe(true);
    const stored = await ownerQuery(
      TENANT_B,
      `SELECT "credentialsEncrypted" AS v FROM "AttendanceDevice" WHERE id = 'dev-b'`,
    );
    expect(stored.rows[0].v).toBe(`enc:${SENTINEL}`);

    // Empty-string stored credential reads presence=false.
    await seed(TENANT_B, 'dev-empty', '');
    const empty: any = await inTenant(TENANT_B, () =>
      serviceB().updateDevice('dev-empty', { name: 'Empty' }),
    );
    drizzleResults.push(empty);
    expect(empty.hasCredentials).toBe(false);
  }, 60_000);

  it('delete: A returns ciphertext (pin), B presence-only; missing 404s', async () => {
    const { a, b } = await twin(
      () => serviceA().deleteDevice('dev-a'),
      () => serviceB().deleteDevice('dev-b'),
    );
    expect(a.credentialsEncrypted).toBe(`enc:${SENTINEL}`);
    expect(b.hasCredentials).toBe(true);
    expect(b.credentialsEncrypted).toBeUndefined();
    const gone = await ownerQuery(
      TENANT_B,
      `SELECT count(*)::int AS n FROM "AttendanceDevice" WHERE id = 'dev-b'`,
    );
    expect(gone.rows[0].n).toBe(0);

    await expect(
      inTenant(TENANT_A, () => serviceA().deleteDevice('dev-a')),
    ).rejects.toThrow('Attendance device not found');
    await expect(
      inTenant(TENANT_B, () => serviceB().deleteDevice('dev-b')),
    ).rejects.toThrow('Attendance device not found');
    await expect(
      inTenant(TENANT_B, () =>
        serviceB().updateDevice('dev-b', { name: 'x' }),
      ),
    ).rejects.toThrow('Attendance device not found');
  }, 60_000);

  it('isolation: tenant B cannot update/delete tenant C device', async () => {
    await expect(
      inTenant(TENANT_B, () =>
        serviceB().updateDevice('dev-c', { name: 'hijack' }),
      ),
    ).rejects.toThrow('Attendance device not found');
    await expect(
      inTenant(TENANT_B, () => serviceB().deleteDevice('dev-c')),
    ).rejects.toThrow('Attendance device not found');
    const intact = await ownerQuery(
      TENANT_C,
      `SELECT name, "credentialsEncrypted" AS v FROM "AttendanceDevice" WHERE id = 'dev-c'`,
    );
    expect(intact.rows[0].name).toBe('Gate');
    expect(intact.rows[0].v).toBe(`enc:${SENTINEL}-C`);
    // C's own delete is presence-only, no sentinel.
    const deleted: any = await inTenant(TENANT_C, () =>
      serviceB().deleteDevice('dev-c'),
    );
    drizzleResults.push(deleted);
    expect(deleted.hasCredentials).toBe(true);
    expect(JSON.stringify(deleted)).not.toContain(SENTINEL);
  }, 60_000);
});
