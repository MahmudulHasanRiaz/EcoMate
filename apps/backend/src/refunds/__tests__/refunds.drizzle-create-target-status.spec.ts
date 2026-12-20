import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { RefundsService } from '../refunds.service';

/**
 * Packet24-E ('refunds.create-target-status', flag-off):
 * create() with targetStatusId naming a NON-Cancelled status
 * converts whole-tx; Cancelled target and cancelToo stay
 * Prisma-pinned; flag off is byte-identical Prisma.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = Object.fromEntries(
  [
    'refunds.reads',
    'refunds.writes',
    'refunds.create-approve',
    'refunds.create-target-status',
  ].map((k) => [k, { owner: 'drizzle-migration', description: 't', expiry: 't' }]),
);
const makeFlags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'refunds.create-target-status',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function makeHarness(opts: {
  on: boolean;
  targetName?: string | null;
  priorRefunded?: string;
  orderTotal?: string;
}) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    if (text.includes('FROM "Order"') && text.includes('displayId'))
      return [
        {
          id: 'ord-1',
          displayId: 'ORD-1',
          kind: 'SALE',
          timeline: [],
          total: opts.orderTotal ?? '300.00',
        },
      ];
    if (text.includes('"OrderStatus"'))
      return opts.targetName === null
        ? []
        : [{ id: 'st-1', name: opts.targetName ?? 'Returned' }];
    if (text.includes('"PaymentGateway"'))
      return [{ id: 'gw-1', code: 'bkash', accountId: 'acc-1' }];
    if (text.includes('SUM(amount)') && text.includes('"Payment"'))
      return [{ total: '300.00' }];
    if (text.includes('SUM(amount)') && text.includes('method IS NULL'))
      return [{ total: '0' }];
    if (text.includes('SUM(amount)') && text.includes("'completed', 'approved'"))
      return [{ total: opts.priorRefunded ?? '0' }];
    if (text.includes('"Dispatch"')) return [];
    if (text.includes('sourcePaymentId') && text.includes("status = 'completed'"))
      return [];
    if (text.includes('ORDER BY "createdAt" ASC')) return [{ id: 'pay-1' }];
    if (text.includes('FROM "Payment"') && text.includes('gatewayCode'))
      return [{ gatewayCode: 'bkash', accountId: 'acc-1', account: 'bkash' }];
    if (text.includes('FOR UPDATE') && text.includes('"Order"'))
      return [{ id: 'ord-1', timeline: [] }];
    if (text.startsWith('INSERT INTO "Refund"'))
      return [
        {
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
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ];
    if (text.startsWith('INSERT INTO "Payment"')) return [{ id: 'pay-neg-1' }];
    if (text.startsWith('UPDATE "Order"')) return [];
    return [];
  });
  const database = {
    withTenant: jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    ),
  };
  const prismaOrderFind = jest.fn().mockResolvedValue(null);
  const prisma = {
    order: { findFirst: prismaOrderFind },
    refund: { findFirst: jest.fn() },
    dispatch: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(),
  };
  const journal = { tryPostRefundMirror: jest.fn().mockResolvedValue(undefined) };
  const svc = new RefundsService(
    prisma as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    journal as never,
    database as never,
    makeFlags(opts.on),
  );
  return { svc, calls, database, prismaOrderFind, journal };
}

const dto = {
  orderId: 'ord-1',
  amount: 100,
  method: 'bkash',
  reason: 'damaged',
  targetStatusId: 'st-1',
} as never;

describe('refunds.create-target-status dual-path (packet24-E)', () => {
  it('flag on, non-Cancelled target: one tx, status+PARTIAL_REFUNDED in final UPDATE', async () => {
    const h = makeHarness({ on: true });
    const refund = (await inTenant(() =>
      h.svc.create(dto, 'user-1', 'staff@x.test'),
    )) as { id: string };
    expect(refund.id).toBe('ref-1');
    expect(h.database.withTenant).toHaveBeenCalledTimes(1);
    expect(h.prismaOrderFind).not.toHaveBeenCalled();
    const upd = h.calls.find((c) => c.text.startsWith('UPDATE "Order"'));
    expect(upd?.text).toContain('"statusId" = $4');
    expect(upd?.params).toEqual(
      expect.arrayContaining(['st-1', 'PARTIAL_REFUNDED']),
    );
    // every statement tenant-scoped
    for (const c of h.calls) {
      expect(c.text).toContain('tenant_id');
      expect(c.params?.[0]).toBe(TENANT_ID);
    }
    expect(h.journal.tryPostRefundMirror).toHaveBeenCalledWith('pay-neg-1', 'pay-1');
  });

  it('exact full-refund boundary: prior approved sum == total -> REFUNDED', async () => {
    const h = makeHarness({
      on: true,
      priorRefunded: '300.00',
      orderTotal: '300.00',
    });
    await inTenant(() => h.svc.create(dto, 'user-1', 'staff@x.test'));
    const upd = h.calls.find((c) => c.text.startsWith('UPDATE "Order"'));
    expect(upd?.params).toEqual(expect.arrayContaining(['REFUNDED']));
  });

  it('invalid target: 400 before any INSERT (pinned atomicity hardening)', async () => {
    const h = makeHarness({ on: true, targetName: null });
    await expect(
      inTenant(() => h.svc.create(dto, 'user-1', 'staff@x.test')),
    ).rejects.toThrow('Invalid target status');
    expect(h.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('Cancelled target: falls through to Prisma pinned path, no SQL writes', async () => {
    const h = makeHarness({ on: true, targetName: 'Cancelled' });
    await expect(
      inTenant(() => h.svc.create(dto, 'user-1', 'staff@x.test')),
    ).rejects.toThrow('Order not found');
    expect(h.prismaOrderFind).toHaveBeenCalled();
    expect(h.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('flag off: Prisma path only, database untouched', async () => {
    const h = makeHarness({ on: false });
    await expect(
      inTenant(() => h.svc.create(dto, 'user-1', 'staff@x.test')),
    ).rejects.toThrow('Order not found');
    expect(h.database.withTenant).not.toHaveBeenCalled();
    expect(h.prismaOrderFind).toHaveBeenCalled();
  });
});
