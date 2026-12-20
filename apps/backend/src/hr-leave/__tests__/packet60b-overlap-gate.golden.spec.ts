import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { HrLeaveService } from '../hr-leave.service';

/**
 * Golden twin-path, packet60-B (flag OFF in prod): tenant
 * A = Prisma assertNoOverlap (exact pre-packet leg,
 * id-only select), tenant B = Drizzle
 * 'hr-leave.overlap-gate' (Prisma booby-trapped), tenant
 * C = isolation. Identical logical seed per tenant
 * (prefixed ids): pending + approved block, rejected +
 * cancelled never block, boundary-touching ranges block
 * (lte/gte inclusive), adjacent ranges pass, excludeId
 * exempts self only, other employee passes — outcome
 * must match A vs B with zero diff, and no tenant can
 * be blocked by another tenant's leave request.
 * assertNoOverlap is private; exercised directly
 * (packet59b precedent) — its createRequest/
 * approveRequest callers stay pinned Prisma /
 * 'hr-leave.writes' on both paths, and the row itself
 * (reason/decisionNote/approvedById) is never selected.
 * No pinned divergence: Prisma already selects id only.
 *
 * Run: PACKET60B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet60b-overlap-gate.golden --runInBand
 */
const describeGolden =
  process.env.PACKET60B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SCHEMA_SQL = `
CREATE TYPE "LeaveStatus" AS ENUM ('pending', 'approved', 'rejected', 'cancelled');
CREATE TABLE "LeaveRequest" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL, "employeeId" TEXT NOT NULL, "typeId" TEXT NOT NULL,
  "startDate" TIMESTAMP(3) NOT NULL, "endDate" TIMESTAMP(3) NOT NULL,
  days INT NOT NULL, reason TEXT NOT NULL,
  status "LeaveStatus" NOT NULL DEFAULT 'pending',
  "decisionNote" TEXT, "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3), "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
ALTER TABLE "LeaveRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LeaveRequest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LeaveRequest"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "LeaveRequest" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'hr-leave.overlap-gate';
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
const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const CONFLICT =
  'err:Overlapping leave request already exists for this employee.';

function serviceB() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return new HrLeaveService(boom as never, db, flags(true));
}
const serviceA = () => new HrLeaveService(prismaA, db, flags(false));

const assertGate = (
  svc: HrLeaveService,
  employeeId: string,
  start: string,
  end: string,
  excludeId?: string,
) =>
  (
    svc as never as {
      assertNoOverlap: (
        e: string,
        s: Date,
        en: Date,
        x?: string,
      ) => Promise<void>;
    }
  ).assertNoOverlap(employeeId, d(start), d(end), excludeId);

const outcome = async (
  svc: HrLeaveService,
  tenantId: string,
  employeeId: string,
  start: string,
  end: string,
  excludeId?: string,
): Promise<string> => {
  try {
    await inTenant(tenantId, () =>
      assertGate(svc, employeeId, start, end, excludeId),
    );
    return 'ok';
  } catch (err) {
    return `err:${(err as Error).message}`;
  }
};

async function seed(tenantId: string, p: string) {
  await db.withTenant(tenantId, async (tx) => {
    const rows: [string, string, string, string, string][] = [
      // id suffix, employee, status, start, end
      ['pending', 'emp-1', 'pending', '2026-01-10', '2026-01-12'],
      ['approved', 'emp-2', 'approved', '2026-01-10', '2026-01-12'],
      ['rejected', 'emp-1', 'rejected', '2026-02-01', '2026-02-03'],
      ['cancelled', 'emp-1', 'cancelled', '2026-03-01', '2026-03-03'],
    ];
    for (const [suffix, emp, status, start, end] of rows) {
      await tx.query(
        `INSERT INTO "LeaveRequest"
           (tenant_id, id, "employeeId", "typeId", "startDate",
            "endDate", days, reason, status, "decisionNote",
            "approvedById")
         VALUES ($1, $2, $3, $4, $5, $6, 3, 'secret-reason',
                 $7::"LeaveStatus", 'secret-note', 'secret-approver')`,
        [
          tenantId,
          `${p}-${suffix}`,
          `${p}-${emp}`,
          `${p}-lt-1`,
          `${start} 00:00:00`,
          `${end} 00:00:00`,
          status,
        ],
      );
    }
  });
}

describeGolden('packet60-B hr-leave.overlap-gate golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet60b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet60b',
    };
    db = new DatabaseService({ config });
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
    await seed(TENANT_C, 'c');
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

  it('twin parity: block/pass matrix incl. boundaries + excludeId', async () => {
    const cases: [string, string, string, string | undefined, string][] = [
      // employee suffix, start, end, exclude suffix, expected
      ['emp-1', '2026-01-11', '2026-01-13', undefined, CONFLICT],
      ['emp-2', '2026-01-11', '2026-01-13', undefined, CONFLICT],
      ['emp-1', '2026-02-02', '2026-02-04', undefined, 'ok'],
      ['emp-1', '2026-03-02', '2026-03-04', undefined, 'ok'],
      ['emp-1', '2026-01-13', '2026-01-14', undefined, 'ok'],
      ['emp-1', '2026-01-08', '2026-01-09', undefined, 'ok'],
      ['emp-1', '2026-01-12', '2026-01-14', undefined, CONFLICT],
      ['emp-1', '2026-01-08', '2026-01-10', undefined, CONFLICT],
      ['emp-1', '2026-01-10', '2026-01-12', 'pending', 'ok'],
      ['emp-1', '2026-01-10', '2026-01-12', 'approved', CONFLICT],
      ['emp-3', '2026-01-10', '2026-01-12', undefined, 'ok'],
    ];
    for (const [emp, start, end, exclude, expected] of cases) {
      const a = await outcome(
        serviceA(),
        TENANT_A,
        `a-${emp}`,
        start,
        end,
        exclude ? `a-${exclude}` : undefined,
      );
      const b = await outcome(
        serviceB(),
        TENANT_B,
        `b-${emp}`,
        start,
        end,
        exclude ? `b-${exclude}` : undefined,
      );
      expect(b).toBe(a);
      expect(b).toBe(expected);
    }
  }, 60_000);

  it('isolation: C rows never block B (or A), block C itself', async () => {
    // B asking about C's employee: C's pending row invisible.
    expect(
      await outcome(serviceB(), TENANT_B, 'c-emp-1', '2026-01-11', '2026-01-13'),
    ).toBe('ok');
    // C asking about its own employee: blocked.
    expect(
      await outcome(serviceB(), TENANT_C, 'c-emp-1', '2026-01-11', '2026-01-13'),
    ).toBe(CONFLICT);
    // C asking about B's employee: invisible.
    expect(
      await outcome(serviceB(), TENANT_C, 'b-emp-1', '2026-01-11', '2026-01-13'),
    ).toBe('ok');
    // A (Prisma) likewise cannot see C.
    expect(
      await outcome(serviceA(), TENANT_A, 'c-emp-1', '2026-01-11', '2026-01-13'),
    ).toBe('ok');
  }, 60_000);
});
