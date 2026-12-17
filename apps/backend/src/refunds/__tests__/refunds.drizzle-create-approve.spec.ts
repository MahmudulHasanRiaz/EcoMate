import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { RefundsService } from '../refunds.service';

/**
 * Packet22-B money closure ('refunds.create-approve', flag-off).
 * Plain create + pending->approved / approved->completed via
 * exact bignumber SQL; cancelToo (packet29-A key, off here) /
 * targetStatusId / approved->rejected stay Prisma.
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
  'refunds.create-approve': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // packet24-E: registered so the targetStatusId branch can
  // resolve (env here never enables it; its own spec covers on).
  'refunds.create-target-status': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // packet29-A: registered so the cancelToo branch can resolve
  // (env here never enables it; its own spec covers on).
  'refunds.cancel-too': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const makeFlags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'refunds.create-approve',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function refundRow(over: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT_ID,
    id: 'ref-1',
    orderId: 'ord-1',
    amount: '100.00',
    reason: 'damaged',
    status: 'pending',
    processedBy: null,
    processedAt: null,
    notes: null,
    method: 'bkash',
    exchangeOrderId: null,
    sourcePaymentId: 'pay-1',
    createdAt: new Date('2026-12-17T10:00:00.000Z'),
    updatedAt: new Date('2026-12-17T10:00:00.000Z'),
    ...over,
  };
}

function makeHarness(on: boolean, paid = '300.10', legacy = '0.20') {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    if (text.includes('FROM "Order"') && text.includes('displayId'))
      return [{ id: 'ord-1', displayId: 'ORD-1', kind: 'SALE', timeline: [] }];
    if (text.includes('"PaymentGateway"'))
      return [{ id: 'gw-1', code: 'bkash', accountId: 'acc-1' }];
    if (text.includes('SUM(amount)') && text.includes('"Payment"'))
      return [{ total: paid }];
    if (text.includes('SUM(amount)') && text.includes('method IS NULL'))
      return [{ total: legacy }];
    if (text.includes('"Dispatch"')) return [];
    if (
      text.includes('sourcePaymentId') &&
      text.includes("status = 'completed'")
    )
      return [];
    if (text.includes('ORDER BY "createdAt" ASC')) return [{ id: 'pay-1' }];
    if (text.includes('FROM "Payment"') && text.includes('gatewayCode'))
      return [{ gatewayCode: 'bkash', accountId: 'acc-1', account: 'bkash' }];
    if (text.includes('FOR UPDATE') && text.includes('"Order"'))
      return [{ id: 'ord-1', timeline: [] }];
    if (text.startsWith('INSERT INTO "Refund"')) return [refundRow()];
    if (text.startsWith('INSERT INTO "Payment"')) return [{ id: 'pay-neg-1' }];
    if (text.startsWith('UPDATE "Order"')) return [];
    if (text.includes('FROM "Refund"') && text.includes('FOR UPDATE'))
      return [
        { id: 'ref-1', orderId: 'ord-1', status: 'pending', notes: 'old' },
      ];
    if (text.startsWith('UPDATE "Refund"'))
      return [refundRow({ status: 'approved', processedBy: 'user-1' })];
    if (text.includes('order__id'))
      return [
        {
          order__id: 'ord-1',
          order__displayId: 'ORD-1',
          processor__id: null,
          processor__firstName: null,
          processor__lastName: null,
        },
      ];
    return [];
  });
  const database = {
    withTenant: jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    ),
  };
  const prisma = {
    order: { findFirst: jest.fn().mockResolvedValue(null) },
    refund: {
      findFirst: jest
        .fn()
        .mockResolvedValue({
          id: 'ref-1',
          orderId: 'ord-1',
          status: 'approved',
          notes: 'old',
        }),
    },
    dispatch: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(async () => ({ id: 'ref-1', status: 'rejected' })),
  };
  const journal = {
    tryPostRefundMirror: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new RefundsService(
    prisma as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    journal as never,
    database as never,
    makeFlags(on),
  );
  return { svc, prisma, calls, journal };
}

const dto = {
  orderId: 'ord-1',
  amount: 100,
  method: 'bkash',
  reason: 'damaged',
} as never;

describe('refunds.create-approve dual-path (packet22-B)', () => {
  it('flag on: plain create via Drizzle, exact params, journal mirror post-commit', async () => {
    const { svc, prisma, calls, journal } = makeHarness(true);
    const out: any = await inTenant(() => svc.create(dto, 'user-1', 'a@b.c'));
    expect(prisma.order.findFirst).not.toHaveBeenCalled();
    const lock = calls.find((c) => c.text.includes('FOR UPDATE'));
    expect(lock?.text).toContain('tenant_id = $1');
    expect(lock?.params).toEqual([TENANT_ID, 'ord-1']);
    const refundInsert = calls.find((c) =>
      c.text.startsWith('INSERT INTO "Refund"'),
    );
    expect(refundInsert?.params?.[2]).toBe('100');
    const paymentInsert = calls.find((c) =>
      c.text.startsWith('INSERT INTO "Payment"'),
    );
    expect(paymentInsert?.params?.[4]).toBe('-100');
    expect(out.amount.toString()).toBe('100');
    expect(out.order).toEqual({ displayId: 'ORD-1' });
    expect(journal.tryPostRefundMirror).toHaveBeenCalledWith(
      'pay-neg-1',
      'pay-1',
    );
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });

  it('flag on: exact outstanding gate rejects with exact decimal message', async () => {
    const { svc, calls } = makeHarness(true);
    await expect(
      inTenant(() =>
        svc.create({ ...(dto as object), amount: 299.91 } as never),
      ),
    ).rejects.toThrow('outstanding refundable: 299.9');
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('create-approve on, cancel-too off: cancelToo stays Prisma', async () => {
    const { svc, prisma, calls } = makeHarness(true);
    await expect(
      inTenant(() =>
        svc.create({ ...(dto as object), cancelToo: true } as never),
      ),
    ).rejects.toThrow('Order not found');
    expect(prisma.order.findFirst).toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('create-approve on, create-target-status off: targetStatusId stays Prisma', async () => {
    const { svc, prisma, calls } = makeHarness(true);
    await expect(
      inTenant(() =>
        svc.create({ ...(dto as object), targetStatusId: 'st-1' } as never),
      ),
    ).rejects.toThrow('Order not found');
    expect(prisma.order.findFirst).toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('flag off: create stays Prisma', async () => {
    const { svc, prisma, calls } = makeHarness(false);
    await expect(inTenant(() => svc.create(dto))).rejects.toThrow(
      'Order not found',
    );
    expect(prisma.order.findFirst).toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('flag on: pending->approved via Drizzle conditional update', async () => {
    const { svc, prisma, calls } = makeHarness(true);
    const out: any = await inTenant(() =>
      svc.updateStatus('ref-1', { status: 'approved' }, 'user-1'),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(out.status).toBe('approved');
    const upd = calls.find((c) => c.text.startsWith('UPDATE "Refund"'));
    expect(upd?.text).toContain('r.status = $7');
    expect(upd?.params?.[0]).toBe(TENANT_ID);
  });

  it('flag on: approved->rejected stays Prisma pinned', async () => {
    const { svc, prisma, calls } = makeHarness(true);
    await inTenant(() =>
      svc.updateStatus('ref-1', { status: 'rejected' }, 'user-1'),
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });
});
