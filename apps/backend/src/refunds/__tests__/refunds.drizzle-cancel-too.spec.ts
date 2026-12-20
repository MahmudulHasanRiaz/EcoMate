import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { RefundsService } from '../refunds.service';

/**
 * Packet29-A ('refunds.cancel-too', flag-off): cancelToo
 * converts whole-tx (refund+ledger+Cancelled/REFUNDED+
 * timeline+stock release leaf+dispatch apply twin); prepare()
 * stays pre-tx after the read-only guard precheck; flag off
 * is byte-identical Prisma. Golden proof:
 * packet29a-refunds-cancel-too.golden.spec.ts.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = Object.fromEntries(
  [
    'refunds.reads',
    'refunds.writes',
    'refunds.create-approve',
    'refunds.create-target-status',
    'refunds.cancel-too',
  ].map((k) => [k, { owner: 'drizzle-migration', description: 't', expiry: 't' }]),
);
const makeFlags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'refunds.cancel-too',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const MANUAL_PLAN = {
  orderId: 'ord-1',
  dispatches: [],
  cancellable: [],
  blockedReason: null,
  outcomes: [
    {
      dispatchId: 'dsp-1',
      courier: 'steadfast',
      reference: 'SF-9',
      mode: 'MANUAL',
      response: { manual: true, warning: 'panel' },
    },
  ],
};

function makeHarness(opts: {
  on: boolean;
  withDispatchCancel?: boolean;
  activeDispatch?: boolean;
  strayDispatch?: boolean;
  cancelledConfigured?: boolean;
}) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const events: string[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    if (text.includes('FROM "Order"') && text.includes('displayId'))
      return [
        {
          id: 'ord-1',
          displayId: 'ORD-1',
          kind: 'SALE',
          timeline: [],
          total: '300.00',
        },
      ];
    if (text.includes('"PaymentGateway"'))
      return [{ id: 'gw-1', code: 'bkash', accountId: 'acc-1' }];
    if (text.includes('SUM(amount)') && text.includes('"Payment"'))
      return [{ total: '300.00' }];
    if (text.includes('SUM(amount)') && text.includes('method IS NULL'))
      return [{ total: '0' }];
    if (text.includes('"Dispatch"') && text.includes('<> ALL'))
      return opts.strayDispatch ? [{ status: 'DISPATCHED' }] : [];
    if (text.includes('FROM "Dispatch"'))
      return opts.activeDispatch ? [{ status: 'DISPATCHED' }] : [];
    if (text.includes('sourcePaymentId') && text.includes("status = 'completed'"))
      return [];
    if (text.includes('ORDER BY "createdAt" ASC') && text.includes('"Payment"'))
      return [{ id: 'pay-1' }];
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
          amount: '300.00',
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
    if (text.includes('"OrderStatus"') && text.includes("'Cancelled'"))
      return opts.cancelledConfigured === false
        ? []
        : [{ id: 'st-cancelled', name: 'Cancelled' }];
    if (text.startsWith('UPDATE "Dispatch"')) return [{ id: 'dsp-1' }];
    // restoreForOrderInTx leaf (zero items/cycle in this harness)
    if (
      text.includes('"OrderStockCycle"') ||
      text.includes('"SystemSetting"') ||
      text.includes('"OrderItem"') ||
      text.includes('FROM "Return"')
    )
      return [];
    if (text.startsWith('UPDATE "Order"')) return [{ id: 'ord-1' }];
    return [];
  });
  const database = {
    withTenant: jest.fn(async (_t: string, fn: never) => {
      events.push('withTenant');
      return (fn as (tx: { query: typeof query }) => Promise<unknown>)({
        query,
      });
    }),
  };
  const prismaOrderFind = jest.fn().mockResolvedValue(null);
  const prisma = {
    order: { findFirst: prismaOrderFind },
    refund: { findFirst: jest.fn() },
    dispatch: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(),
  };
  const prepare = jest.fn(async () => {
    events.push('prepare');
    return MANUAL_PLAN;
  });
  const journal = { tryPostRefundMirror: jest.fn().mockResolvedValue(undefined) };
  const svc = new RefundsService(
    prisma as never,
    {} as never,
    undefined,
    undefined,
    opts.withDispatchCancel === false
      ? undefined
      : ({ prepare } as never),
    journal as never,
    database as never,
    makeFlags(opts.on),
  );
  return { svc, calls, events, database, prismaOrderFind, prepare, journal };
}

const dto = (amount = 300) =>
  ({
    orderId: 'ord-1',
    amount,
    method: 'bkash',
    reason: 'damaged',
    cancelToo: true,
  }) as never;

describe('refunds.cancel-too dual-path (packet29-A)', () => {
  it('flag on, MANUAL dispatch: precheck -> prepare -> one write tx, Prisma leg order', async () => {
    const h = makeHarness({ on: true });
    const refund = (await inTenant(() =>
      h.svc.create(dto(), 'user-1', 'staff@x.test'),
    )) as { id: string };
    expect(refund.id).toBe('ref-1');
    // read-only precheck tx, courier prepare, then ONE write tx
    expect(h.events).toEqual(['withTenant', 'prepare', 'withTenant']);
    expect(h.prepare).toHaveBeenCalledWith('ord-1', 'user-1');
    expect(h.prismaOrderFind).not.toHaveBeenCalled();
    const idx = (frag: string) =>
      h.calls.findIndex((c) => c.text.includes(frag));
    const orderUpd = h.calls.find(
      (c) =>
        c.text.startsWith('UPDATE "Order"') && c.text.includes("'REFUNDED'"),
    );
    expect(orderUpd?.params).toEqual(
      expect.arrayContaining(['st-cancelled']),
    );
    const timeline = JSON.parse(orderUpd?.params?.[2] as string) as Array<
      Record<string, unknown>
    >;
    expect(timeline.map((e) => e.type ?? e.status)).toEqual([
      'refund',
      'Cancelled',
    ]);
    // refund slice + ledger before order write before stock
    // leaf before dispatch flip before dispatch timeline append
    expect(idx('INSERT INTO "Refund"')).toBeLessThan(idx("'REFUNDED'"));
    expect(idx("'REFUNDED'")).toBeLessThan(idx('"OrderStockCycle"'));
    expect(idx('"OrderStockCycle"')).toBeLessThan(idx('UPDATE "Dispatch"'));
    const append = h.calls.find((c) => c.text.includes('COALESCE(o.timeline'));
    expect(append).toBeDefined();
    const entries = JSON.parse(append?.params?.[2] as string) as Array<
      Record<string, unknown>
    >;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      type: 'dispatch.cancelled',
      panelCancelPending: true,
      courierReference: 'SF-9',
      performedBy: 'user-1',
    });
    const dsp = h.calls.find((c) => c.text.startsWith('UPDATE "Dispatch"'));
    expect(dsp?.text).toContain("d.status <> 'CANCELLED'");
    expect(dsp?.text).not.toContain('"panelCancelConfirmedAt" =');
    // every statement tenant-scoped, $1 = tenant
    for (const c of h.calls) {
      expect(c.text).toContain('tenant_id');
      expect(c.params?.[0]).toBe(TENANT_ID);
    }
    expect(h.journal.tryPostRefundMirror).toHaveBeenCalledWith(
      'pay-neg-1',
      'pay-1',
    );
  });

  it('partial refund: precheck throws FULL coverage, courier never pushed, no writes', async () => {
    const h = makeHarness({ on: true });
    await expect(
      inTenant(() => h.svc.create(dto(100), 'user-1', 'staff@x.test')),
    ).rejects.toThrow(
      'Refund with cancel requires a FULL refund: 200 would still be outstanding',
    );
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.database.withTenant).toHaveBeenCalledTimes(1);
    expect(h.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('stray dispatch after prepare: under-lock refusal before any write', async () => {
    const h = makeHarness({ on: true, strayDispatch: true });
    await expect(
      inTenant(() => h.svc.create(dto(), 'user-1', 'staff@x.test')),
    ).rejects.toThrow('active dispatch (DISPATCHED)');
    expect(h.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('no dispatchCancel wired: in-tx active-dispatch guard (Prisma parity)', async () => {
    const h = makeHarness({
      on: true,
      withDispatchCancel: false,
      activeDispatch: true,
    });
    await expect(
      inTenant(() => h.svc.create(dto(), 'user-1', 'staff@x.test')),
    ).rejects.toThrow('active dispatch (DISPATCHED)');
    expect(h.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('Cancelled status missing: 400, stock/dispatch legs never run (tx rolls back)', async () => {
    const h = makeHarness({ on: true, cancelledConfigured: false });
    await expect(
      inTenant(() => h.svc.create(dto(), 'user-1', 'staff@x.test')),
    ).rejects.toThrow('Cancelled status not configured');
    expect(h.calls.some((c) => c.text.includes('"OrderStockCycle"'))).toBe(
      false,
    );
    expect(h.calls.some((c) => c.text.startsWith('UPDATE "Dispatch"'))).toBe(
      false,
    );
  });

  it('flag off: Prisma path only, database + prepare untouched', async () => {
    const h = makeHarness({ on: false });
    await expect(
      inTenant(() => h.svc.create(dto(), 'user-1', 'staff@x.test')),
    ).rejects.toThrow('Order not found');
    expect(h.database.withTenant).not.toHaveBeenCalled();
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.prismaOrderFind).toHaveBeenCalled();
  });
});
