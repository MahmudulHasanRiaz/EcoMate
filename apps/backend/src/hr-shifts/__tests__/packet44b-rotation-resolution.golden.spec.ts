import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { ShiftService } from '../hr-shifts.service';

/**
 * Golden twin-path, packet44-B (flag OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle ('hr-shifts.rotation-resolution'),
 * tenant C = isolation (same employee id shape, different
 * preset — must never leak into B). Identical seed in A/B;
 * pinned: open-only rotation sorted by weekday, closed rows
 * excluded, missing employee 404 both paths, mid-day
 * reassignment newest-effective wins, closed-during-day row
 * still governs until superseded, boundary rows excluded
 * (effectiveFrom = day+1, effectiveTo = day start), no
 * assignment -> null, overnight DerivableShift parity.
 * Duplicate open weekday rows: Prisma order is unspecified, so
 * only the SQL leg is asserted (latest-effective wins, pinned).
 *
 * Run: PACKET44B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet44b-rotation-resolution.golden --runInBand
 */
const describeGolden =
  process.env.PACKET44B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const KEY = 'hr-shifts.rotation-resolution';
const MONDAY = new Date('2026-12-07T00:00:00.000Z');
const SUNDAY = new Date('2026-12-06T00:00:00.000Z');

const RLS = (table: string) => `
ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${table}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO ecomate_app;
`;

const SCHEMA_SQL = `
CREATE TABLE "Employee" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE "ShiftPreset" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  code TEXT NOT NULL,
  "startTime" TEXT NOT NULL,
  "endTime" TEXT NOT NULL,
  "graceMinutes" INT NOT NULL DEFAULT 10,
  "breakMinutes" INT NOT NULL DEFAULT 60,
  "standardMinutes" INT NOT NULL,
  overnight BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  notes TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE "ShiftAssignment" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "shiftPresetId" TEXT NOT NULL,
  "dayOfWeek" INT NOT NULL,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "effectiveTo" TIMESTAMP(3),
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE ("employeeId", "dayOfWeek", "effectiveFrom")
);
${RLS('Employee')}
${RLS('ShiftPreset')}
${RLS('ShiftAssignment')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEY }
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

const service = (on: boolean) => new ShiftService(prismaA, db, flags(on));

const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

// Same logical seed per tenant; ids prefixed per tenant so a
// cross-tenant leak is visible in the returned rows.
async function seed(tenantId: string, prefix: string) {
  await db.withTenant(tenantId, async (tx) => {
    const emp = `INSERT INTO "Employee" (tenant_id, id) VALUES ($1, $2)`;
    for (const e of ['emp-1', 'emp-2', 'emp-3', 'emp-4', 'emp-dup']) {
      await tx.query(emp, [tenantId, `${prefix}-${e}`]);
    }
    const preset = `INSERT INTO "ShiftPreset"
      (tenant_id, id, name, code, "startTime", "endTime", "graceMinutes",
       "breakMinutes", "standardMinutes", overnight)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`;
    await tx.query(preset, [
      tenantId,
      `${prefix}-gen`,
      'General',
      'GEN',
      '09:00',
      '17:00',
      10,
      60,
      420,
      false,
    ]);
    await tx.query(preset, [
      tenantId,
      `${prefix}-night`,
      'Night',
      'NGT',
      '22:00',
      '06:00',
      5,
      30,
      450,
      true,
    ]);
    await tx.query(preset, [
      tenantId,
      `${prefix}-early`,
      'Early',
      'EAR',
      '06:00',
      '14:00',
      10,
      60,
      420,
      false,
    ]);
    const asg = `INSERT INTO "ShiftAssignment"
      (tenant_id, id, "employeeId", "shiftPresetId", "dayOfWeek",
       "effectiveFrom", "effectiveTo")
      VALUES ($1, $2, $3, $4, $5, $6, $7)`;
    // emp-1: Mon general (open), Wed night (open), Tue early (closed).
    await tx.query(asg, [
      tenantId,
      `${prefix}-a1`,
      `${prefix}-emp-1`,
      `${prefix}-gen`,
      1,
      '2026-11-01 00:00:00',
      null,
    ]);
    await tx.query(asg, [
      tenantId,
      `${prefix}-a2`,
      `${prefix}-emp-1`,
      `${prefix}-night`,
      3,
      '2026-11-01 00:00:00',
      null,
    ]);
    await tx.query(asg, [
      tenantId,
      `${prefix}-a3`,
      `${prefix}-emp-1`,
      `${prefix}-early`,
      2,
      '2026-10-01 00:00:00',
      '2026-11-01 00:00:00',
    ]);
    // emp-2: Monday reassigned mid-day 2026-12-07 (early -> night).
    await tx.query(asg, [
      tenantId,
      `${prefix}-a4`,
      `${prefix}-emp-2`,
      `${prefix}-early`,
      1,
      '2026-12-01 00:00:00',
      '2026-12-07 09:00:00',
    ]);
    await tx.query(asg, [
      tenantId,
      `${prefix}-a5`,
      `${prefix}-emp-2`,
      `${prefix}-night`,
      1,
      '2026-12-07 09:00:00',
      null,
    ]);
    // emp-3: Monday row effective exactly next day -> excluded on 12-07.
    await tx.query(asg, [
      tenantId,
      `${prefix}-a6`,
      `${prefix}-emp-3`,
      `${prefix}-gen`,
      1,
      '2026-12-08 00:00:00',
      null,
    ]);
    // emp-4: Monday row closed exactly at day start -> excluded.
    await tx.query(asg, [
      tenantId,
      `${prefix}-a7`,
      `${prefix}-emp-4`,
      `${prefix}-gen`,
      1,
      '2026-11-01 00:00:00',
      '2026-12-07 00:00:00',
    ]);
    // emp-dup: two OPEN Monday rows (duplicate-open pin, SQL leg only).
    await tx.query(asg, [
      tenantId,
      `${prefix}-a8`,
      `${prefix}-emp-dup`,
      `${prefix}-early`,
      1,
      '2026-11-01 00:00:00',
      null,
    ]);
    await tx.query(asg, [
      tenantId,
      `${prefix}-a9`,
      `${prefix}-emp-dup`,
      `${prefix}-night`,
      1,
      '2026-12-01 00:00:00',
      null,
    ]);
  });
}

describeGolden('packet44-B rotation-resolution golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet44b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet44b',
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

  // Strip tenant-scoped identity; compare the rest byte-for-byte.
  const shapeRotation = (r: {
    employeeId: string;
    rotation: {
      dayOfWeek: number;
      shift: { id: string; name: string; code: string };
    }[];
  }) => ({
    employeeId: r.employeeId.replace(/^[abc]-/, ''),
    rotation: r.rotation.map((x) => ({
      dayOfWeek: x.dayOfWeek,
      shift: { ...x.shift, id: x.shift.id.replace(/^[abc]-/, '') },
    })),
  });

  it('getRotation parity: open-only, weekday-sorted', async () => {
    const a = await inTenant(TENANT_A, () =>
      service(false).getRotation('a-emp-1'),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).getRotation('b-emp-1'),
    );
    expect(shapeRotation(b)).toEqual(shapeRotation(a));
    expect(b.rotation.map((x) => x.shift.id)).toEqual(['b-gen', 'b-night']);
  });

  it('getRotation missing employee 404 parity + isolation', async () => {
    await expect(
      inTenant(TENANT_A, () => service(false).getRotation('a-nope')),
    ).rejects.toThrow('Employee not found');
    await expect(
      inTenant(TENANT_B, () => service(true).getRotation('b-nope')),
    ).rejects.toThrow('Employee not found');
    // Tenant C's employee is invisible from B.
    await expect(
      inTenant(TENANT_B, () => service(true).getRotation('c-emp-1')),
    ).rejects.toThrow('Employee not found');
    const c = await inTenant(TENANT_C, () =>
      service(true).getRotation('c-emp-1'),
    );
    expect(c.rotation.map((x) => x.shift.id)).toEqual(['c-gen', 'c-night']);
  });

  it('getRotation duplicate open weekday: SQL latest-effective wins (pinned)', async () => {
    const b = await inTenant(TENANT_B, () =>
      service(true).getRotation('b-emp-dup'),
    );
    expect(b.rotation).toEqual([
      { dayOfWeek: 1, shift: { id: 'b-night', name: 'Night', code: 'NGT' } },
    ]);
  });

  it.each([
    ['emp-1', MONDAY, '09:00'],
    ['emp-1', SUNDAY, null],
    ['emp-2', MONDAY, '22:00'], // mid-day reassignment, newest wins
    ['emp-3', MONDAY, null], // effective exactly day+1 excluded
    ['emp-4', MONDAY, null], // closed exactly at day start excluded
  ])('resolveFor parity %s %s -> %s', async (emp, day, expected) => {
    const a = await inTenant(TENANT_A, () =>
      service(false).resolveFor(`a-${emp}`, day as Date),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).resolveFor(`b-${emp}`, day as Date),
    );
    expect(b).toEqual(a);
    if (expected === null) expect(b).toBeNull();
    else expect(b?.startTime).toBe(expected);
  });

  it('resolveFor overnight shape parity + isolation', async () => {
    const b = await inTenant(TENANT_B, () =>
      service(true).resolveFor('b-emp-2', MONDAY),
    );
    expect(b).toEqual({
      startTime: '22:00',
      endTime: '06:00',
      graceMinutes: 5,
      breakMinutes: 30,
      standardMinutes: 450,
      overnight: true,
    });
    // Tenant C's employee resolves nothing from B.
    const leak = await inTenant(TENANT_B, () =>
      service(true).resolveFor('c-emp-2', MONDAY),
    );
    expect(leak).toBeNull();
  });
});
