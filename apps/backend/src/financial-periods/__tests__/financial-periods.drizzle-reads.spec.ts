import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { FinancialPeriodsService } from '../financial-periods.service';

/**
 * Dual-path read tests (packet16-G, hr-schedule pattern).
 * Fakes prove flag selection, SQL/params and shape — NOT
 * golden proof (real-DB golden owed before flag-on).
 * financial-periods.reads is NOT yet in the shipped registry
 * (shared registry untouched); local registry mirrors the
 * entry the integrator must add.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'financial-periods.reads': {
    owner: 'drizzle-migration',
    description: 'Financial-periods read closures served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'financial-periods.reads',
  });

function makePrisma() {
  return {
    financialPeriod: {
      findMany: jest.fn().mockResolvedValue([{ id: 'per-1' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'per-1' }),
    },
    $transaction: jest.fn(),
  };
}

function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(async () => queue.shift() ?? []);
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _opts?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const PERIOD_ROW = {
  tenantId: TENANT_ID,
  id: 'per-1',
  name: 'December 2026',
  startDate: '2026-12-01T00:00:00.000Z',
  endDate: new Date('2026-12-31T23:59:59.999Z'),
  isClosed: false,
  createdAt: '2026-11-30T10:00:00.000Z',
  updatedAt: '2026-11-30T10:00:00.000Z',
};

describe('FinancialPeriodsService closure-flag selection', () => {
  it('flag off: Prisma path, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = new FinancialPeriodsService(
      prisma as never,
      database as never,
      makeFlags({}) as never,
    );
    await expect(inTenant(() => svc.findAll())).resolves.toEqual([
      { id: 'per-1' },
    ]);
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.financialPeriod.findMany).toHaveBeenCalledWith({
      orderBy: { startDate: 'desc' },
    });
  });

  it('flag on: findAll exact shape, dates as Date, tenant-bound SQL', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([[PERIOD_ROW]]);
    const svc = new FinancialPeriodsService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const result = await inTenant(() => svc.findAll());
    expect(Object.keys(result[0])).toEqual([
      'tenantId',
      'id',
      'name',
      'startDate',
      'endDate',
      'isClosed',
      'createdAt',
      'updatedAt',
    ]);
    expect(result[0].startDate).toBeInstanceOf(Date);
    expect(result[0].startDate.toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    expect(prisma.financialPeriod.findMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('p.tenant_id = $1');
    expect(sql).toContain(`AT TIME ZONE 'UTC'`);
    expect(sql).toContain('ORDER BY p."startDate" DESC, p.id ASC');
    expect(params).toEqual([TENANT_ID]);
  });

  it('flag on: findOne hit and miss (NotFound same as Prisma)', async () => {
    const { database, query } = makeDatabase([[PERIOD_ROW], []]);
    const svc = new FinancialPeriodsService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    const found = await inTenant(() => svc.findOne('per-1'));
    expect(found.name).toBe('December 2026');
    const [sql, params] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('p.id = $2');
    expect(params).toEqual([TENANT_ID, 'per-1']);
    await expect(inTenant(() => svc.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      inTenant(() => svc.findOne('nope2')),
    ).rejects.toThrow('Financial period with ID nope2 not found');
  });

  it('flag on but unwired database: throws, no silent Prisma', async () => {
    const svc = new FinancialPeriodsService(
      makePrisma() as never,
      undefined,
      enabled() as never,
    );
    await expect(inTenant(() => svc.findAll())).rejects.toThrow(/not wired/);
  });
});
