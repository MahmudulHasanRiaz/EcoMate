import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { RefundsService } from '../refunds.service';

/**
 * Dual-path write tests (packet20g, 'refunds.writes'). ONLY
 * pending -> rejected is dual-pathed; approved/completed and
 * approved -> rejected stay Prisma pinned (money aggregates).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'refunds.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'refunds.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // Packet22-B: registered here so the create-approve selector
  // resolves (flag stays off in this suite).
  'refunds.create-approve': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const makeFlags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'refunds.writes' }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function makeHarness(on: boolean, status = 'pending') {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    if (text.startsWith('UPDATE'))
      return [
        {
          tenantId: TENANT_ID,
          id: 'ref-1',
          orderId: 'ord-1',
          amount: '500.00',
          reason: 'damaged',
          status: 'rejected',
          processedBy: 'user-1',
          processedAt: new Date('2026-12-17T10:00:00.000Z'),
          notes: 'no',
          method: null,
          exchangeOrderId: null,
          sourcePaymentId: null,
          createdAt: new Date('2026-12-01T10:00:00.000Z'),
          updatedAt: new Date('2026-12-17T10:00:00.000Z'),
        },
      ];
    return [
      {
        order__id: 'ord-1',
        order__displayId: 'ORD-1',
        processor__id: 'user-1',
        processor__firstName: 'A',
        processor__lastName: 'B',
      },
    ];
  });
  const database = {
    withTenant: jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    ),
  };
  const prisma = {
    refund: {
      findFirst: jest
        .fn()
        .mockResolvedValue({
          id: 'ref-1',
          orderId: 'ord-1',
          status,
          notes: 'old',
        }),
    },
    dispatch: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(async () => ({ id: 'ref-1', status: 'approved' })),
  };
  const svc = new RefundsService(
    prisma as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    database as never,
    makeFlags(on),
  );
  return { svc, prisma, calls };
}

describe('refunds.writes dual-path (packet20g)', () => {
  it('flag on: pending->rejected via Drizzle, conditional, tenant $1', async () => {
    const { svc, prisma, calls } = makeHarness(true);
    const out = await inTenant(() =>
      svc.updateStatus('ref-1', { status: 'rejected', notes: 'no' }, 'user-1'),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(calls[0].text).toContain('UPDATE "Refund" AS r');
    expect(calls[0].text).toContain("r.status = 'pending'");
    expect(calls[0].params).toEqual([TENANT_ID, 'ref-1', 'user-1', 'no']);
    expect(out.status).toBe('rejected');
    expect(out.order).toEqual({ id: 'ord-1', displayId: 'ORD-1' });
    expect(out.processor).toEqual({
      id: 'user-1',
      firstName: 'A',
      lastName: 'B',
    });
    expect(out.amount.toString()).toBe('500');
  });

  it('flag on (writes only): pending->approved stays Prisma (create-approve off)', async () => {
    const { svc, prisma, calls } = makeHarness(true);
    await inTenant(() =>
      svc.updateStatus('ref-1', { status: 'approved' }, 'user-1'),
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('flag on: approved->rejected stays Prisma pinned (reverses counted sum)', async () => {
    const { svc, prisma, calls } = makeHarness(true, 'approved');
    await inTenant(() =>
      svc.updateStatus('ref-1', { status: 'rejected' }, 'user-1'),
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('flag off: pending->rejected stays Prisma', async () => {
    const { svc, prisma, calls } = makeHarness(false);
    await inTenant(() =>
      svc.updateStatus('ref-1', { status: 'rejected' }, 'user-1'),
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });
});
