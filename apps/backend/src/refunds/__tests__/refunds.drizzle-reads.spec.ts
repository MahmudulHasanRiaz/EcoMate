import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { RefundsService } from '../refunds.service';

/**
 * Dual-path read tests (packet16-F, hr-schedule pattern). Fakes
 * prove flag selection, SQL/params and shape — NOT golden proof
 * (real-DB golden owed before flag-on). 'refunds.reads' is not
 * in the shipped registry yet; the coordinator registers it +
 * env in the packet16 integration, so the spec supplies its own
 * registry entry.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'refunds.reads': {
    owner: 'drizzle-migration',
    description: 'Refunds module read closures served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
  // Packet22-B: selector resolves here; flag stays off in this suite.
  'refunds.create-approve': {
    owner: 'drizzle-migration',
    description: 'Refunds create/approve money closure.',
    expiry: 'Remove with the Prisma money path at L3.',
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
    DRIZZLE_CLOSURES: 'refunds.reads',
  });
const disabled = () => makeFlags({});

function refundRow(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT_ID,
    id: 'refund-1',
    orderId: 'order-1',
    amount: '1250.50',
    reason: 'damaged',
    status: 'completed',
    processedBy: 'user-1',
    processedAt: new Date('2026-12-01T10:00:00.000Z'),
    notes: null,
    method: 'bkash',
    exchangeOrderId: null,
    sourcePaymentId: 'pay-1',
    createdAt: new Date('2026-12-01T09:00:00.000Z'),
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    order__displayId: 'ORD-1',
    processor__id: 'user-1',
    processor__firstName: 'Ayesha',
    processor__lastName: 'Rahman',
    ...overrides,
  };
}

function makePrisma() {
  return {
    refund: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-refund' }]),
      count: jest.fn().mockResolvedValue(1),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-refund' }),
    },
  };
}

function makeDatabase(handler: (sql: string, params?: unknown[]) => unknown[]) {
  const query = jest.fn(async (sql: string, params?: unknown[]) =>
    handler(sql, params),
  );
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _opts?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

function makeService(prisma: any, database?: any, flags?: any) {
  return new RefundsService(
    prisma,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    database,
    flags,
  );
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('RefundsService closure-flag selection', () => {
  it('flag off: findAll/findOne stay on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, disabled());
    const list = await inTenant(() => svc.findAll({ status: 'completed' }));
    expect(list.data).toEqual([{ id: 'prisma-refund' }]);
    const one = await inTenant(() => svc.findOne('refund-1'));
    expect(one).toEqual({ id: 'prisma-refund' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on: findAll reads via SQL, Decimal exact, shape pinned', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase((sql) =>
      sql.includes('count(*)') ? [{ total: '1' }] : [refundRow()],
    );
    const svc = makeService(prisma, database, enabled());
    const list = await inTenant(() =>
      svc.findAll({ page: 2, perPage: 10, status: 'completed' }),
    );
    expect(prisma.refund.findMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('tenant_id = $1');
    expect(sql).toContain('amount::text');
    expect(sql).toContain('LEFT JOIN "User"');
    expect(params).toEqual([TENANT_ID, 'completed', 10, 10]);
    expect(list.meta).toEqual({
      total: 1,
      page: 2,
      perPage: 10,
      totalPages: 1,
    });
    const row = list.data[0] as any;
    expect(row.amount).toBeInstanceOf(Prisma.Decimal);
    expect(row.amount.toString()).toBe('1250.5');
    expect(row.order).toEqual({ displayId: 'ORD-1' });
    expect(row.processor).toEqual({
      id: 'user-1',
      firstName: 'Ayesha',
      lastName: 'Rahman',
    });
    expect(row.createdAt).toEqual(new Date('2026-12-01T09:00:00.000Z'));
  });

  it('flag on: findOne maps null processor and throws when missing', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase(() => [
      refundRow({
        processedBy: null,
        processor__id: null,
        processor__firstName: null,
        processor__lastName: null,
      }),
    ]);
    const svc = makeService(prisma, database, enabled());
    const one = (await inTenant(() => svc.findOne('refund-1'))) as any;
    expect(one.processor).toBeNull();

    const missing = makeService(
      prisma,
      makeDatabase(() => []).database,
      enabled(),
    );
    await expect(
      inTenant(() => missing.findOne('nope')),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('flag on but unwired: throws instead of silently serving Prisma', async () => {
    const svc = makeService(makePrisma(), undefined, enabled());
    await expect(inTenant(() => svc.findAll({}))).rejects.toThrow(
      'refunds.reads',
    );
  });

  it('flag on: updateStatus pre-read stays Prisma pinned', async () => {
    const prisma = makePrisma();
    prisma.refund.findFirst.mockResolvedValue({
      id: 'refund-1',
      status: 'completed',
      orderId: 'order-1',
      notes: null,
    });
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, enabled());
    await expect(
      inTenant(() =>
        svc.updateStatus('refund-1', { status: 'approved' } as never, 'u1'),
      ),
    ).rejects.toThrow('Cannot transition');
    expect(prisma.refund.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});
