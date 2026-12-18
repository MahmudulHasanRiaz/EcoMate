import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { ShiftService } from '../hr-shifts.service';

/**
 * Golden twin-path, packet56-B (flag OFF in prod): tenant
 * A = Prisma ensureAssignablePreset (exact pre-packet leg,
 * full-row findFirst — hence the full scalar column set
 * below), tenant B = Drizzle
 * 'hr-shifts.preset-assignment-gate' (Prisma booby-trapped),
 * tenant C = isolation. ShiftPreset `id` is the global PK,
 * so each tenant seeds its own ids; active outcome
 * (name:isActive), retired outcome and ghost/other-tenant
 * outcome (identical messages) must match A vs B with zero
 * diff, and no tenant can prove existence of another
 * tenant's preset. ensureAssignablePreset is private;
 * exercised directly (packet55b precedent) — its
 * setRotationDay caller and the bulkSetRotation
 * in-transaction preset read stay pinned Prisma /
 * 'hr-shifts.writes' on both paths.
 *
 * Run: PACKET56B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet56b-preset-assignment-gate.golden --runInBand
 */
const describeGolden =
  process.env.PACKET56B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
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
CREATE TABLE "ShiftPreset" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "startTime" TEXT NOT NULL,
  "endTime" TEXT NOT NULL,
  "graceMinutes" INTEGER NOT NULL DEFAULT 10,
  "breakMinutes" INTEGER NOT NULL DEFAULT 60,
  "standardMinutes" INTEGER NOT NULL,
  "overnight" BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ShiftPreset_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "ShiftPreset" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ShiftPreset" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ShiftPreset"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "ShiftPreset"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "ShiftPreset" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'hr-shifts.preset-assignment-gate';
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
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

function serviceB() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return new ShiftService(boom as never, db, flags(true));
}
const serviceA = () => new ShiftService(prismaA, db, flags(false));

const ensure = (svc: ShiftService, id: string) =>
  (
    svc as never as {
      ensureAssignablePreset: (
        id: string,
      ) => Promise<{ name: string; isActive: boolean }>;
    }
  ).ensureAssignablePreset(id);

// Normalized outcome: the two consumed fields, or the
// identical error message. A vs B must be byte-identical
// strings (zero diff).
const outcome = async (
  svc: ShiftService,
  tenantId: string,
  id: string,
): Promise<string> => {
  try {
    const row = await inTenant(tenantId, () => ensure(svc, id));
    return `ok:${row.name}:${row.isActive}`;
  } catch (err) {
    return `err:${(err as Error).message}`;
  }
};

async function seed(
  tenantId: string,
  id: string,
  name: string,
  isActive: boolean,
) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(
      `INSERT INTO "ShiftPreset" (id, name, code, "startTime", "endTime", "standardMinutes", "isActive") VALUES ($1, $2, $3, '09:00', '17:00', 420, $4)`,
      [id, name, `CODE-${id}`, isActive],
    );
  } finally {
    await owner.end().catch(() => undefined);
  }
}

describeGolden('packet56-B hr-shifts.preset-assignment-gate golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet56b] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seed(TENANT_A, 'sp-a', 'General', true);
    await seed(TENANT_A, 'sp-a-ret', 'Retired', false);
    await seed(TENANT_B, 'sp-b', 'General', true);
    await seed(TENANT_B, 'sp-b-ret', 'Retired', false);
    await seed(TENANT_C, 'sp-c', 'General', true);
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet56b',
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

  it('twin parity: active, retired, ghost, other-tenant id', async () => {
    // Own-tenant active hit.
    expect(await outcome(serviceB(), TENANT_B, 'sp-b')).toBe(
      await outcome(serviceA(), TENANT_A, 'sp-a'),
    );
    expect(await outcome(serviceB(), TENANT_B, 'sp-b')).toBe(
      'ok:General:true',
    );
    // Retired preset in both tenants.
    expect(await outcome(serviceB(), TENANT_B, 'sp-b-ret')).toBe(
      await outcome(serviceA(), TENANT_A, 'sp-a-ret'),
    );
    expect(await outcome(serviceB(), TENANT_B, 'sp-b-ret')).toBe(
      'err:That shift preset is retired and cannot be assigned',
    );
    // Ghost id in both tenants.
    expect(await outcome(serviceB(), TENANT_B, 'ghost')).toBe(
      await outcome(serviceA(), TENANT_A, 'ghost'),
    );
    expect(await outcome(serviceB(), TENANT_B, 'ghost')).toBe(
      'err:Shift preset not found',
    );
    // Other tenant's real id reads as missing on both paths.
    expect(await outcome(serviceB(), TENANT_B, 'sp-a')).toBe(
      await outcome(serviceA(), TENANT_A, 'sp-b'),
    );
    expect(await outcome(serviceB(), TENANT_B, 'sp-a')).toBe(
      'err:Shift preset not found',
    );
  }, 60_000);

  it('isolation: C preset invisible to B, visible to C', async () => {
    expect(await outcome(serviceB(), TENANT_B, 'sp-c')).toBe(
      'err:Shift preset not found',
    );
    expect(await outcome(serviceB(), TENANT_C, 'sp-c')).toBe(
      'ok:General:true',
    );
    expect(await outcome(serviceB(), TENANT_C, 'sp-b')).toBe(
      'err:Shift preset not found',
    );
    // A (Prisma) likewise cannot see C.
    expect(await outcome(serviceA(), TENANT_A, 'sp-c')).toBe(
      'err:Shift preset not found',
    );
  }, 60_000);
});
