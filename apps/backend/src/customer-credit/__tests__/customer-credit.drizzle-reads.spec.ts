import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CustomerCreditService } from '../customer-credit.service';

/**
 * Dual-path read tests (packet16-G, hr-schedule pattern).
 * Fakes prove flag selection, SQL/params and shape — NOT
 * golden proof (real-DB golden owed before flag-on).
 * customer-credit.reads is NOT yet in the shipped registry
 * (shared registry untouched); local registry mirrors the
 * entry the integrator must add.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'customer-credit.reads': {
    owner: 'drizzle-migration',
    description: 'Customer-credit read closures served by Drizzle.',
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
    DRIZZLE_CLOSURES: 'customer-credit.reads',
  });

function makePrisma() {
  return {
    customerCreditEntry: {
      aggregate: jest
        .fn()
        .mockResolvedValue({ _sum: { amount: new Prisma.Decimal('42.50') } }),
      findMany: jest.fn().mockResolvedValue([{ id: 'e-1' }]),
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

describe('CustomerCreditService closure-flag selection', () => {
  it('flag off: Prisma path, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = new CustomerCreditService(
      prisma as never,
      undefined,
      undefined,
      database as never,
      makeFlags({}) as never,
    );
    await expect(inTenant(() => svc.balance('cust-1'))).resolves.toBe(42.5);
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.customerCreditEntry.aggregate).toHaveBeenCalled();
  });

  it('flag on: balance from exact ::text sum, round2 shaping shared', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [{ total: '123.456' }],
    ]);
    const svc = new CustomerCreditService(
      prisma as never,
      undefined,
      undefined,
      database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc.balance('cust-1'))).resolves.toBe(123.46);
    expect(prisma.customerCreditEntry.aggregate).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('COALESCE(SUM(amount), 0)::text');
    expect(sql).toContain('tenant_id = $1');
    expect(params).toEqual([TENANT_ID, 'cust-1']);
  });

  it('flag on: getProfile entries exact shape, amount Decimal', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ total: '0' }],
      [
        {
          tenantId: TENANT_ID,
          id: 'e-2',
          customerId: 'cust-1',
          orderId: 'ord-1',
          paymentId: 'pay-1',
          amount: '-50.25',
          reason: 'applied:ord-1',
          createdBy: 'user-9',
          createdAt: '2026-12-02T10:00:00.000Z',
        },
        {
          tenantId: TENANT_ID,
          id: 'e-1',
          customerId: 'cust-1',
          orderId: 'ord-1',
          paymentId: 'pay-0',
          amount: '50.25',
          reason: 'overpayment:ord-1',
          createdBy: null,
          createdAt: new Date('2026-12-01T10:00:00.000Z'),
        },
      ],
    ]);
    const svc = new CustomerCreditService(
      prisma as never,
      undefined,
      undefined,
      database as never,
      enabled() as never,
    );
    const result = await inTenant(() => svc.getProfile('cust-1'));
    expect(result.balance).toBe(0);
    expect(Object.keys(result.entries[0])).toEqual([
      'tenantId',
      'id',
      'customerId',
      'orderId',
      'paymentId',
      'amount',
      'reason',
      'createdBy',
      'createdAt',
    ]);
    expect(result.entries[0].amount).toBeInstanceOf(Prisma.Decimal);
    expect(result.entries[0].amount.toString()).toBe('-50.25');
    expect(result.entries[0].createdAt).toBeInstanceOf(Date);
    expect(prisma.customerCreditEntry.findMany).not.toHaveBeenCalled();
    const [sql, params] = query.mock.calls[1] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('e.tenant_id = $1');
    expect(sql).toContain('e."amount"::text');
    expect(sql).toContain(`AT TIME ZONE 'UTC'`);
    expect(sql).toContain('ORDER BY e."createdAt" DESC, e.id DESC');
    expect(params).toEqual([TENANT_ID, 'cust-1']);
  });

  it('flag on but unwired database: throws, no silent Prisma', async () => {
    const svc = new CustomerCreditService(
      makePrisma() as never,
      undefined,
      undefined,
      undefined,
      enabled() as never,
    );
    await expect(inTenant(() => svc.balance('cust-1'))).rejects.toThrow(
      /not wired/,
    );
  });
});
