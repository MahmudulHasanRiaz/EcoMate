import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { DEFAULT_ACCESS_PRESET_ID, EmployeesService } from '../employees.service';

/**
 * Golden twin-path, packet61-B (flag OFF in prod):
 * tenant A = Prisma resolveDefaultPresetId (exact
 * pre-packet legs, id-only selects), tenant B = Drizzle
 * 'employees.default-preset-resolution' (Prisma
 * booby-trapped), tenant C = isolation/decoys. The
 * legacy fixed-id row is a shared PK that can belong
 * to only one tenant, so parity runs in two phases:
 * phase 1 legacy owned by A (A -> legacy, B falls
 * through to its own system Manager), then setup moves
 * the legacy row to B (B -> legacy, A falls through to
 * its own system Manager) — both paths prove legacy
 * precedence AND fall-through with zero diff. C holds
 * only decoys (non-system "Manager", system "Admin")
 * and must resolve undefined: another tenant's legacy/
 * Manager rows never leak. resolveDefaultPresetId is
 * private; exercised directly (packet60b precedent) —
 * its create() caller stays pinned Prisma on both
 * paths, and permissions/name/description are never
 * selected. No pinned divergence: Prisma already
 * selects id only.
 *
 * Run: PACKET61B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet61b-default-preset-resolution.golden --runInBand
 */
const describeGolden =
  process.env.PACKET61B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SCHEMA_SQL = `
CREATE TABLE "AccessPreset" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL, name TEXT NOT NULL, description TEXT,
  permissions TEXT[] NOT NULL DEFAULT '{}',
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id), UNIQUE (tenant_id, name)
);
ALTER TABLE "AccessPreset" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AccessPreset" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AccessPreset"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "AccessPreset" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'employees.default-preset-resolution';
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
  return new EmployeesService(boom as never, undefined, db, flags(true));
}
const serviceA = () => new EmployeesService(prismaA, undefined, db, flags(false));

const resolveIn = (svc: EmployeesService, tenantId: string) =>
  inTenant(tenantId, () =>
    (
      svc as never as {
        resolveDefaultPresetId: () => Promise<string | undefined>;
      }
    ).resolveDefaultPresetId(),
  );

async function seed(
  tenantId: string,
  rows: [string, string, boolean][],
) {
  await db.withTenant(tenantId, async (tx) => {
    for (const [id, name, isSystem] of rows) {
      await tx.query(
        `INSERT INTO "AccessPreset"
           (tenant_id, id, name, description, permissions, "isSystem")
         VALUES ($1, $2, $3, 'secret-description',
                 ARRAY['secret:permission'], $4)`,
        [tenantId, id, name, isSystem],
      );
    }
  });
}

describeGolden('packet61-B employees.default-preset-resolution golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet61b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet61b',
    };
    db = new DatabaseService({ config });
    // Phase 1: legacy row owned by A; each of A/B also
    // has its own system Manager; C has decoys only.
    await seed(TENANT_A, [
      [DEFAULT_ACCESS_PRESET_ID, 'LegacyManager', true],
      ['a-manager', 'Manager', true],
    ]);
    await seed(TENANT_B, [['b-manager', 'Manager', true]]);
    await seed(TENANT_C, [
      ['c-manager-custom', 'Manager', false],
      ['c-admin', 'Admin', true],
    ]);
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

  it('phase 1: A (Prisma) legacy wins; B (Drizzle) falls through to own Manager; C decoys -> undefined', async () => {
    expect(await resolveIn(serviceA(), TENANT_A)).toBe(
      DEFAULT_ACCESS_PRESET_ID,
    );
    expect(await resolveIn(serviceB(), TENANT_B)).toBe('b-manager');
    expect(await resolveIn(serviceB(), TENANT_C)).toBeUndefined();
  }, 60_000);

  it('phase 2: legacy moved to B — B legacy wins, A falls through to own Manager, C still undefined', async () => {
    // Setup-only mutation via bootstrap admin (FORCE RLS
    // rightly blocks the app/owner roles from moving a
    // row across tenants); never a query under test.
    // adminUrl targets the bootstrap DB; retarget it at
    // the scratch DB (pathname from ownerUrl).
    const adminTarget = new URL(golden.adminUrl);
    adminTarget.pathname = new URL(golden.ownerUrl).pathname;
    const admin = new Client({ connectionString: adminTarget.toString() });
    try {
      await admin.connect();
      await admin.query(
        `UPDATE "AccessPreset" SET tenant_id = $1 WHERE id = $2`,
        [TENANT_B, DEFAULT_ACCESS_PRESET_ID],
      );
    } finally {
      await admin.end().catch(() => undefined);
    }
    expect(await resolveIn(serviceB(), TENANT_B)).toBe(
      DEFAULT_ACCESS_PRESET_ID,
    );
    expect(await resolveIn(serviceA(), TENANT_A)).toBe('a-manager');
    expect(await resolveIn(serviceB(), TENANT_C)).toBeUndefined();
  }, 60_000);
});
