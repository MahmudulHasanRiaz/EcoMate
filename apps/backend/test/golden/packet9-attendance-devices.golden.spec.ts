import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { AttendanceDevicesDrizzleRepository } from '../../src/attendance-devices/attendance-devices-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet9 owed golden
 * (PLAN-v3 §5/§3, DEC-22): attendance-devices
 * 'attendance-devices.crud' closure — listDevices (safe select +
 * counts, credentials never selected), create/update/deleteDevice,
 * findDevice, updateSyncState, listMappings (+ profile displays),
 * createMapping outcomes, deleteMapping, listEvents,
 * AttendanceSettings find/upsert. ingestEvents is NOT in this
 * closure (stays Prisma, cross-pool) and not covered here.
 *
 * New path = AttendanceDevicesDrizzleRepository on
 * DatabaseService.withTenant (explicit tenant_id predicate + RLS).
 * Old-shape reads = parameterized SQL on a raw pg client with the
 * tenant GUC set tx-locally by hand and NO explicit tenant
 * predicate — what Prisma effectively executes under RLS alone —
 * in DEVICE_SAFE_SELECT / Prisma model order, counts computed the
 * Prisma way (_count + groupBy). Canonical-JSON zero-diff required
 * on reads; writes proven by old-shape read-back + exact state.
 * credentialsEncrypted is seeded with a recognisable secret and
 * asserted absent (key and value) from every list-shaped result;
 * create/update return it at repository level (service strips —
 * strip shape asserted), delete returns it (Prisma parity,
 * preserved deliberately).
 *
 * FK constraints deliberately omitted (packet6/7/8/9 precedent);
 * Employee/"User" carry only columns this closure touches
 * ("User" is UserProfile's @@map name). Device/mapping/event/
 * settings types/defaults/uniques/enums mirror
 * prisma/schema.prisma — note mapping uniques are
 * (deviceId, deviceEmployeeId)/(deviceId, employeeId), NOT
 * tenant-scoped, exactly as schema. RLS/guard posture mirrors
 * 0002_rls_and_tenant_guards.
 *
 * Deliberate deviations, both sides equally: id DESC tiebreaker
 * inside Prisma's createdAt/occurredAt-DESC ties. Documented
 * repository deviations asserted as-is: updateDevice whitelist
 * ignores unknown/syncStatus/credentials keys (Prisma validation
 * error unreachable via DTO); invalid listEvents status surfaces
 * SQLSTATE 22P02 (Prisma validation error).
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const SECRET_A = 'ENC-SECRET-A-DO-NOT-LEAK';
const SECRET_B = 'ENC-SECRET-B-DO-NOT-LEAK';

const TENANT_TABLES = [
  'AttendanceDevice', 'DeviceEmployeeMapping', 'RawAttendanceEvent',
  'AttendanceSettings', 'Employee', 'User',
];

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

CREATE TYPE "AttendanceDeviceSyncStatus" AS ENUM
  ('IDLE','CONNECTED','DISCONNECTED','SYNCING','FAILED');
CREATE TYPE "AttendanceEventType" AS ENUM
  ('CHECK_IN','CHECK_OUT','BREAK_START','BREAK_END','PUNCH');
CREATE TYPE "AttendanceEventStatus" AS ENUM
  ('PENDING','UNMAPPED','PROCESSED','FAILED','SKIPPED');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP','MACHINE','NONE');
CREATE TYPE "AttendanceModeSetting" AS ENUM ('APP','MACHINE','BOTH');

CREATE TABLE "AttendanceDevice" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL,
    "deviceType" TEXT NOT NULL, "vendor" TEXT, "identifier" TEXT,
    "location" TEXT, "connectionMethod" TEXT NOT NULL DEFAULT 'API',
    "host" TEXT, "port" INTEGER,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "syncStatus" "AttendanceDeviceSyncStatus" NOT NULL DEFAULT 'IDLE',
    "lastSyncAt" TIMESTAMP(3), "lastSyncError" TEXT,
    "credentialsEncrypted" TEXT, "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AttendanceDevice_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DeviceEmployeeMapping" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "deviceId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL, "deviceEmployeeId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DeviceEmployeeMapping_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DeviceEmployeeMapping_deviceId_deviceEmployeeId_key"
  ON "DeviceEmployeeMapping"("deviceId", "deviceEmployeeId");
CREATE UNIQUE INDEX "DeviceEmployeeMapping_deviceId_employeeId_key"
  ON "DeviceEmployeeMapping"("deviceId", "employeeId");

CREATE TABLE "RawAttendanceEvent" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "deviceId" TEXT, "deviceEmployeeId" TEXT,
    "employeeId" TEXT, "eventType" "AttendanceEventType" NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL, "rawPayload" JSONB,
    "idempotencyKey" TEXT NOT NULL,
    "status" "AttendanceEventStatus" NOT NULL DEFAULT 'PROCESSED',
    "ingestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RawAttendanceEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RawAttendanceEvent_tenant_id_idempotencyKey_key"
  ON "RawAttendanceEvent"("tenant_id", "idempotencyKey");

CREATE TABLE "AttendanceSettings" (
    ${TENANT_COL},
    "id" TEXT NOT NULL DEFAULT 'global',
    "mode" "AttendanceModeSetting" NOT NULL DEFAULT 'APP',
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AttendanceSettings_pkey" PRIMARY KEY ("tenant_id", "id")
);

CREATE TABLE "Employee" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "betterAuthUserId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
    CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "User" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "betterAuthUserId" TEXT,
    "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'AttendanceDevice','DeviceEmployeeMapping','RawAttendanceEvent',
    'AttendanceSettings','Employee','User'
  ] LOOP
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
let repo: AttendanceDevicesDrizzleRepository;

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
    applicationName: 'ecomate-golden-attendance-devices',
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

const DEVICE_OLD_COLS =
  `tenant_id AS "tenantId", id, name, "deviceType", vendor, identifier, ` +
  `location, "connectionMethod", host, port, enabled, "syncStatus", ` +
  `("lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt", "lastSyncError", ` +
  `"credentialsEncrypted", "createdById", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;
const DEVICE_SAFE_OLD_COLS =
  `id, name, "deviceType", vendor, identifier, location, ` +
  `"connectionMethod", host, port, enabled, "syncStatus", ` +
  `("lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt", "lastSyncError", ` +
  `"createdById", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

const W = (d: string) => `${d} 10:00:00`;
const J = (v: unknown) => JSON.stringify(v);

async function seedAll(): Promise<void> {
  // Devices A: createdAt tie dev-a-002/003, Bangla name, nulls.
  await seed(TENANT_A, 'AttendanceDevice', [
    { id: 'dev-a-001', name: 'ঢাকা গেট', deviceType: 'FINGERPRINT', vendor: 'ZKTeco', identifier: 'ZK-1', location: 'Gate', connectionMethod: 'TCP', host: '192.168.1.10', port: 4370, enabled: true, syncStatus: 'CONNECTED', lastSyncAt: W('2026-02-05'), lastSyncError: null, credentialsEncrypted: SECRET_A, createdById: 'admin-1', createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
    { id: 'dev-a-002', name: 'Office', deviceType: 'FACE', vendor: null, identifier: null, location: null, connectionMethod: 'API', host: null, port: null, enabled: false, syncStatus: 'IDLE', lastSyncAt: null, lastSyncError: 'timeout', credentialsEncrypted: null, createdById: null, createdAt: W('2026-02-03'), updatedAt: W('2026-02-03') },
    { id: 'dev-a-003', name: 'Warehouse', deviceType: 'RFID', vendor: 'Hikvision', identifier: 'HK-9', location: 'WH', connectionMethod: 'TCP', host: '192.168.1.11', port: 8000, enabled: true, syncStatus: 'FAILED', lastSyncAt: W('2026-02-04'), lastSyncError: 'refused', credentialsEncrypted: SECRET_A, createdById: 'admin-2', createdAt: W('2026-02-03'), updatedAt: W('2026-02-03') },
  ]);
  await seed(TENANT_B, 'AttendanceDevice', [
    { id: 'dev-b-001', name: 'ঢাকা গেট', deviceType: 'FINGERPRINT', vendor: null, identifier: null, location: null, connectionMethod: 'API', host: null, port: null, enabled: true, syncStatus: 'IDLE', lastSyncAt: null, lastSyncError: null, credentialsEncrypted: SECRET_B, createdById: null, createdAt: W('2026-02-02'), updatedAt: W('2026-02-02') },
  ]);

  await seed(TENANT_A, 'Employee', [
    { id: 'emp-a-1', betterAuthUserId: 'central-1', employeeId: 'EMP-001', attendanceMethod: 'MACHINE' },
    { id: 'emp-a-2', betterAuthUserId: 'central-2', employeeId: 'EMP-002', attendanceMethod: 'APP' },
    { id: 'emp-a-3', betterAuthUserId: 'central-3', employeeId: 'EMP-003', attendanceMethod: 'NONE' },
    { id: 'emp-a-4', betterAuthUserId: 'central-4', employeeId: 'EMP-004', attendanceMethod: 'MACHINE' },
  ]);
  await seed(TENANT_B, 'Employee', [
    { id: 'emp-b-1', betterAuthUserId: 'central-1', employeeId: 'EMP-B01', attendanceMethod: 'MACHINE' },
  ]);
  // Same central id profile in both tenants, different names:
  // A's listMappings must never resolve B's profile.
  await seed(TENANT_A, 'User', [
    { id: 'prof-a-1', betterAuthUserId: 'central-1', firstName: 'আরিফ', lastName: 'হোসেন', email: 'arif@example.com' },
    // central-2 deliberately has no profile.
  ]);
  await seed(TENANT_B, 'User', [
    { id: 'prof-b-1', betterAuthUserId: 'central-1', firstName: 'Wrong', lastName: 'Tenant', email: 'wrong@example.com' },
  ]);

  await seed(TENANT_A, 'DeviceEmployeeMapping', [
    { id: 'map-a-001', deviceId: 'dev-a-001', employeeId: 'emp-a-1', deviceEmployeeId: '1001', createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
    { id: 'map-a-002', deviceId: 'dev-a-001', employeeId: 'emp-a-2', deviceEmployeeId: '1002', createdAt: W('2026-02-02'), updatedAt: W('2026-02-02') },
    { id: 'map-a-003', deviceId: 'dev-a-003', employeeId: 'emp-a-1', deviceEmployeeId: '2001', createdAt: W('2026-02-02'), updatedAt: W('2026-02-02') },
  ]);
  await seed(TENANT_B, 'DeviceEmployeeMapping', [
    { id: 'map-b-001', deviceId: 'dev-b-001', employeeId: 'emp-b-1', deviceEmployeeId: '1001', createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
  ]);

  // Events: occurredAt tie evt-a-002/003, jsonb payload, nulls.
  await seed(TENANT_A, 'RawAttendanceEvent', [
    { id: 'evt-a-001', deviceId: 'dev-a-001', deviceEmployeeId: '1001', employeeId: 'emp-a-1', eventType: 'CHECK_IN', occurredAt: W('2026-02-05'), rawPayload: J({ pin: '1001' }), idempotencyKey: 'k-1', status: 'PROCESSED', ingestedAt: W('2026-02-05') },
    { id: 'evt-a-002', deviceId: 'dev-a-001', deviceEmployeeId: '9999', employeeId: null, eventType: 'PUNCH', occurredAt: W('2026-02-06'), rawPayload: null, idempotencyKey: 'k-2', status: 'UNMAPPED', ingestedAt: W('2026-02-06') },
    { id: 'evt-a-003', deviceId: 'dev-a-001', deviceEmployeeId: '8888', employeeId: null, eventType: 'PUNCH', occurredAt: W('2026-02-06'), rawPayload: J({ pin: '8888', note: 'অজানা' }), idempotencyKey: 'k-3', status: 'UNMAPPED', ingestedAt: W('2026-02-06') },
    { id: 'evt-a-004', deviceId: 'dev-a-003', deviceEmployeeId: '2001', employeeId: 'emp-a-1', eventType: 'CHECK_OUT', occurredAt: W('2026-02-06'), rawPayload: null, idempotencyKey: 'k-4', status: 'FAILED', ingestedAt: W('2026-02-06') },
  ]);
  await seed(TENANT_B, 'RawAttendanceEvent', [
    { id: 'evt-b-001', deviceId: 'dev-b-001', deviceEmployeeId: '1001', employeeId: 'emp-b-1', eventType: 'CHECK_IN', occurredAt: W('2026-02-06'), rawPayload: null, idempotencyKey: 'k-1', status: 'UNMAPPED', ingestedAt: W('2026-02-06') },
  ]);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-attendance-devices] mode=${golden.mode} server=${golden.serverVersion}`);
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
  repo = new AttendanceDevicesDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('attendance-devices golden reads', () => {
  it('listDevices A zero-diff vs old-shape safe-select+counts; no credentials', async () => {
    const rows = await repo.listDevices(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual(['dev-a-003', 'dev-a-002', 'dev-a-001']);
    // Old shape: safe select + _count.mappings + groupBy UNMAPPED.
    const devices = await oldQuery(
      TENANT_A,
      `SELECT ${DEVICE_SAFE_OLD_COLS} FROM "AttendanceDevice" ORDER BY "createdAt" DESC, id DESC`,
      [],
    );
    const old = [];
    for (const d of devices) {
      const mc = await oldQuery(
        TENANT_A,
        `SELECT count(*)::int AS n FROM "DeviceEmployeeMapping" WHERE "deviceId" = $1`,
        [d.id],
      );
      const uc = await oldQuery(
        TENANT_A,
        `SELECT count(*)::int AS n FROM "RawAttendanceEvent" WHERE "deviceId" = $1 AND status = 'UNMAPPED'`,
        [d.id],
      );
      old.push({ ...d, mappingCount: mc[0].n, unmappedEventCount: uc[0].n });
    }
    assertZeroDiff('listDevices A', old, rows);
    expect(rows.find((r) => r.id === 'dev-a-001')).toMatchObject({
      mappingCount: 2, unmappedEventCount: 2,
    });
    const json = JSON.stringify(rows);
    expect(json).not.toContain('credentialsEncrypted');
    expect(json).not.toContain(SECRET_A);
    expect(json).not.toContain(SECRET_B);
  });

  it('listDevices B isolated; findDevice own/cross-tenant', async () => {
    const b = await repo.listDevices(TENANT_B);
    expect(b.map((r) => r.id)).toEqual(['dev-b-001']);
    expect(JSON.stringify(b)).not.toContain(SECRET_B);

    const own = await repo.findDevice(TENANT_A, 'dev-a-001');
    const old = await oldQuery(
      TENANT_A, `SELECT ${DEVICE_OLD_COLS} FROM "AttendanceDevice" WHERE id = $1`,
      ['dev-a-001'],
    );
    assertZeroDiff('findDevice A', old[0], own);
    expect(await repo.findDevice(TENANT_B, 'dev-a-001')).toBeNull();
    expect(await repo.findDevice(TENANT_A, 'dev-b-001')).toBeNull();
    expect(await repo.findDevice(TENANT_A, 'no-such-id')).toBeNull();
  });

  it('listMappings A zero-diff vs old join+profiles; B profile never leaks', async () => {
    const result = await repo.listMappings(TENANT_A, 'dev-a-001');
    expect(result).not.toBeNull();
    expect(result!.mappings.map((m) => m.id)).toEqual(['map-a-002', 'map-a-001']);
    expect(result!.mappings[1].employee).toEqual({
      employeeId: 'EMP-001', betterAuthUserId: 'central-1',
    });
    // Profile display resolves A's name for central-1, not B's.
    expect(result!.profiles).toEqual([
      {
        betterAuthUserId: 'central-1', firstName: 'আরিফ',
        lastName: 'হোসেন', email: 'arif@example.com',
      },
    ]);
    const oldMappings = await oldQuery(
      TENANT_A,
      `SELECT m.tenant_id AS "tenantId", m.id, m."deviceId", m."employeeId", ` +
        `m."deviceEmployeeId", (m."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
        `(m."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
        `e."employeeId" AS "empEmployeeId", e."betterAuthUserId" AS "empBetterAuthUserId" ` +
        `FROM "DeviceEmployeeMapping" m LEFT JOIN "Employee" e ON e.id = m."employeeId" ` +
        `WHERE m."deviceId" = $1 ORDER BY m."createdAt" DESC, m.id DESC`,
      ['dev-a-001'],
    );
    const oldShaped = oldMappings.map((r) => {
      const { empEmployeeId, empBetterAuthUserId, ...rest } = r;
      return {
        ...rest,
        employee: empEmployeeId
          ? { employeeId: empEmployeeId, betterAuthUserId: empBetterAuthUserId }
          : null,
      };
    });
    assertZeroDiff('listMappings A', oldShaped, result!.mappings);
    expect(JSON.stringify(result)).not.toContain(SECRET_A);
    // Cross-tenant / missing device -> null (service 404).
    expect(await repo.listMappings(TENANT_B, 'dev-a-001')).toBeNull();
    expect(await repo.listMappings(TENANT_A, 'no-such-id')).toBeNull();
  });

  it('listEvents A page+total zero-diff, status filter, tie id DESC', async () => {
    const page = await repo.listEvents(TENANT_A, 'dev-a-001', undefined, 0, 2);
    expect(page?.total).toBe(3);
    expect(page?.items.map((e) => e.id)).toEqual(['evt-a-003', 'evt-a-002']);
    const old = await oldQuery(
      TENANT_A,
      `SELECT tenant_id AS "tenantId", id, "deviceId", "deviceEmployeeId", ` +
        `"employeeId", "eventType", ("occurredAt" AT TIME ZONE 'UTC') AS "occurredAt", ` +
        `"rawPayload", "idempotencyKey", status, ` +
        `("ingestedAt" AT TIME ZONE 'UTC') AS "ingestedAt" ` +
        `FROM "RawAttendanceEvent" WHERE "deviceId" = $1 ` +
        `ORDER BY "occurredAt" DESC, id DESC LIMIT $2 OFFSET $3`,
      ['dev-a-001', 2, 0],
    );
    assertZeroDiff('listEvents A page', old, page!.items);
    expect(page!.items[0].rawPayload).toEqual({ pin: '8888', note: 'অজানা' });

    const unmapped = await repo.listEvents(TENANT_A, 'dev-a-001', 'UNMAPPED', 0, 50);
    expect(unmapped?.total).toBe(2);
    expect(unmapped?.items.every((e) => e.status === 'UNMAPPED')).toBe(true);
    expect(await repo.listEvents(TENANT_B, 'dev-a-001', undefined, 0, 50)).toBeNull();
    expect(JSON.stringify(page)).not.toContain(SECRET_A);
  });

  it('listEvents invalid status surfaces SQLSTATE 22P02 (documented)', async () => {
    await expect(
      repo.listEvents(TENANT_A, 'dev-a-001', 'BOGUS', 0, 50),
    ).rejects.toMatchObject({ code: '22P02' });
  });
});

describe('attendance-devices golden writes', () => {
  it('createDevice defaults/nulls + explicit; service strip shape has no credentials', async () => {
    const created = await repo.createDevice(TENANT_A, {
      name: 'New Gate', deviceType: 'FACE', connectionMethod: 'API',
      syncStatus: 'IDLE', credentialsEncrypted: SECRET_A, createdById: 'admin-9',
    });
    expect(created.tenantId).toBe(TENANT_A);
    expect(created.vendor).toBeNull();
    expect(created.host).toBeNull();
    expect(created.port).toBeNull();
    expect(created.enabled).toBe(false);
    expect(created.lastSyncAt).toBeNull();
    expect(created.lastSyncError).toBeNull();
    expect(created.createdAt.getTime()).toBe(created.updatedAt.getTime());
    const old = await oldQuery(
      TENANT_A, `SELECT ${DEVICE_OLD_COLS} FROM "AttendanceDevice" WHERE id = $1`,
      [created.id],
    );
    assertZeroDiff('createDevice read-back', old[0], created);
    // Service strip: { credentialsEncrypted: _omit, ...safe }
    const { credentialsEncrypted: _omit, ...safe } = created;
    expect(JSON.stringify(safe)).not.toContain(SECRET_A);
    expect('credentialsEncrypted' in safe).toBe(false);
  });

  it('updateDevice partial, explicit-null clears, whitelist ignores creds/status', async () => {
    const updated = await repo.updateDevice(TENANT_A, 'dev-a-001', {
      name: 'Renamed Gate', vendor: null, port: 4371,
      syncStatus: 'FAILED', credentialsEncrypted: 'HACKED', bogusKey: 'x',
    });
    expect(updated?.name).toBe('Renamed Gate');
    expect(updated?.vendor).toBeNull();
    expect(updated?.port).toBe(4371);
    expect(updated?.host).toBe('192.168.1.10'); // untouched
    expect(updated?.syncStatus).toBe('CONNECTED'); // stripped, not written
    expect(updated?.credentialsEncrypted).toBe(SECRET_A); // stripped
    expect(updated!.updatedAt.getTime()).toBeGreaterThan(
      new Date('2026-02-01T10:00:00.000Z').getTime(),
    );
    const old = await oldQuery(
      TENANT_A, `SELECT ${DEVICE_OLD_COLS} FROM "AttendanceDevice" WHERE id = $1`,
      ['dev-a-001'],
    );
    assertZeroDiff('updateDevice read-back', old[0], updated);
    expect(await repo.updateDevice(TENANT_B, 'dev-a-001', { name: 'B hack' })).toBeNull();
    expect(await repo.updateDevice(TENANT_A, 'no-such-id', { name: 'x' })).toBeNull();
    expect((await repo.findDevice(TENANT_A, 'dev-a-001'))?.name).toBe('Renamed Gate');
  });

  it('updateSyncState variants + cross-tenant no-op', async () => {
    await repo.updateSyncState(TENANT_A, 'dev-a-002', {
      syncStatus: 'DISCONNECTED', lastSyncError: 'no route',
    });
    let dev = await repo.findDevice(TENANT_A, 'dev-a-002');
    expect(dev?.syncStatus).toBe('DISCONNECTED');
    expect(dev?.lastSyncError).toBe('no route');
    expect(dev?.lastSyncAt).toBeNull();

    const at = new Date('2026-02-07T08:30:00.000Z');
    await repo.updateSyncState(TENANT_A, 'dev-a-002', {
      syncStatus: 'CONNECTED', lastSyncError: null, lastSyncAt: at,
    });
    dev = await repo.findDevice(TENANT_A, 'dev-a-002');
    expect(dev?.syncStatus).toBe('CONNECTED');
    expect(dev?.lastSyncError).toBeNull();
    expect(dev?.lastSyncAt?.toISOString()).toBe(at.toISOString());

    await repo.updateSyncState(TENANT_B, 'dev-a-002', { syncStatus: 'FAILED' });
    expect((await repo.findDevice(TENANT_A, 'dev-a-002'))?.syncStatus).toBe('CONNECTED');
  });

  it('deleteDevice full row incl credentials (Prisma parity); cross-tenant null', async () => {
    expect(await repo.deleteDevice(TENANT_B, 'dev-a-003')).toBeNull();
    expect(await repo.findDevice(TENANT_A, 'dev-a-003')).not.toBeNull();
    const deleted = await repo.deleteDevice(TENANT_A, 'dev-a-003');
    expect(deleted?.id).toBe('dev-a-003');
    expect(deleted?.credentialsEncrypted).toBe(SECRET_A);
    expect(await repo.findDevice(TENANT_A, 'dev-a-003')).toBeNull();
    expect(await repo.deleteDevice(TENANT_A, 'dev-a-003')).toBeNull();
    // B device intact.
    expect((await repo.listDevices(TENANT_B)).map((r) => r.id)).toEqual(['dev-b-001']);
  });

  it('createMapping created shape + every outcome kind', async () => {
    const created = await repo.createMapping(TENANT_A, 'dev-a-002', 'emp-a-4', '3001');
    expect(created.kind).toBe('created');
    if (created.kind === 'created') {
      expect(created.mapping).toMatchObject({
        tenantId: TENANT_A, deviceId: 'dev-a-002',
        employeeId: 'emp-a-4', deviceEmployeeId: '3001',
      });
      expect(created.mapping.createdAt.getTime()).toBe(
        created.mapping.updatedAt.getTime(),
      );
    }
    expect(await repo.createMapping(TENANT_A, 'dev-b-001', 'emp-a-4', '3002'))
      .toEqual({ kind: 'device-not-found' });
    expect(await repo.createMapping(TENANT_A, 'dev-a-002', 'emp-b-1', '3002'))
      .toEqual({ kind: 'employee-not-found' });
    expect(await repo.createMapping(TENANT_A, 'dev-a-002', 'no-such-emp', '3002'))
      .toEqual({ kind: 'employee-not-found' });
    expect(await repo.createMapping(TENANT_A, 'dev-a-002', 'emp-a-3', '3003'))
      .toEqual({ kind: 'none-method' });
    expect(await repo.createMapping(TENANT_A, 'dev-a-001', 'emp-a-4', '1001'))
      .toEqual({ kind: 'conflict-device-employee' });
    expect(await repo.createMapping(TENANT_A, 'dev-a-001', 'emp-a-1', '9999'))
      .toEqual({ kind: 'conflict-employee' });
  });

  it('concurrent createMapping duplicate: exactly one created, one row', async () => {
    const results = await Promise.allSettled([
      repo.createMapping(TENANT_A, 'dev-a-002', 'emp-a-1', '3009'),
      repo.createMapping(TENANT_A, 'dev-a-002', 'emp-a-1', '3009'),
    ]);
    const createdCount = results.filter(
      (r) => r.status === 'fulfilled' && r.value.kind === 'created',
    ).length;
    expect(createdCount).toBe(1);
    // Loser: conflict outcome (pre-check saw row) or SQLSTATE 23505
    // (unique race) — service maps both to ConflictException.
    const loser = results.find(
      (r) => !(r.status === 'fulfilled' && r.value.kind === 'created'),
    )!;
    if (loser.status === 'fulfilled') {
      expect(loser.value.kind).toMatch(/^conflict-/);
    } else {
      expect((loser.reason as { code?: string }).code).toBe('23505');
    }
    const rows = await oldQuery(
      TENANT_A,
      `SELECT id FROM "DeviceEmployeeMapping" WHERE "deviceId" = $1 AND "deviceEmployeeId" = $2`,
      ['dev-a-002', '3009'],
    );
    expect(rows).toHaveLength(1);
  });

  it('deleteMapping own/wrong-device/cross-tenant/repeat', async () => {
    expect(await repo.deleteMapping(TENANT_B, 'dev-a-001', 'map-a-001')).toBe(false);
    expect(await repo.deleteMapping(TENANT_A, 'dev-a-002', 'map-a-001')).toBe(false);
    expect(await repo.deleteMapping(TENANT_A, 'dev-a-001', 'map-a-001')).toBe(true);
    expect(await repo.deleteMapping(TENANT_A, 'dev-a-001', 'map-a-001')).toBe(false);
    const remaining = await repo.listMappings(TENANT_A, 'dev-a-001');
    expect(remaining!.mappings.map((m) => m.id)).toEqual(['map-a-002']);
  });

  it('settings find-null, upsert insert/update, undefined keeps, null clears, B independent', async () => {
    expect(await repo.findSettings(TENANT_A)).toBeNull();
    const inserted = await repo.upsertSettings(TENANT_A, 'MACHINE', 'admin-1');
    expect(inserted).toMatchObject({
      tenantId: TENANT_A, id: 'global', mode: 'MACHINE', updatedById: 'admin-1',
    });
    expect(inserted.createdAt.getTime()).toBe(inserted.updatedAt.getTime());

    const kept = await repo.upsertSettings(TENANT_A, 'BOTH');
    expect(kept.mode).toBe('BOTH');
    expect(kept.updatedById).toBe('admin-1'); // undefined strips, keeps
    expect(kept.createdAt.getTime()).toBe(inserted.createdAt.getTime());

    const cleared = await repo.upsertSettings(TENANT_A, 'APP', null);
    expect(cleared.mode).toBe('APP');
    expect(cleared.updatedById).toBeNull();

    const found = await repo.findSettings(TENANT_A);
    const old = await oldQuery(
      TENANT_A,
      `SELECT tenant_id AS "tenantId", id, mode, "updatedById", ` +
        `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
        `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
        `FROM "AttendanceSettings" WHERE id = 'global'`,
      [],
    );
    assertZeroDiff('settings read-back', old[0], found);

    // Same id 'global' in B is a different row (composite PK).
    expect(await repo.findSettings(TENANT_B)).toBeNull();
    await repo.upsertSettings(TENANT_B, 'MACHINE', 'admin-b');
    expect((await repo.findSettings(TENANT_A))?.mode).toBe('APP');
    expect((await repo.findSettings(TENANT_B))?.mode).toBe('MACHINE');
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
        'SELECT count(*)::text AS n FROM "AttendanceDevice"',
      );
      expect(res.rows[0].n).toBe('0');
    } finally {
      client.release();
    }
  });
});
