import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DispatchService } from '../dispatch.service';

/**
 * Packet30-B 'dispatch.create' + 'dispatch.update-status'
 * whole-tx twins (flag OFF; coordinator registers keys).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'dispatch.reads': { owner: 't', description: 't', expiry: 't' },
  'dispatch.writes': { owner: 't', description: 't', expiry: 't' },
  'dispatch.create': { owner: 't', description: 't', expiry: 't' },
  'dispatch.update-status': { owner: 't', description: 't', expiry: 't' },
};
function makeFlags(closures?: string) {
  return new ClosureFlagsService({
    env: (closures
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: closures }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
type Handler = (
  text: string,
  params?: unknown[],
) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, withTenant, calls };
}
function makeService(
  prisma: unknown,
  database: unknown,
  flags: ClosureFlagsService,
  extra: { courierManager?: unknown; ordersService?: unknown } = {},
) {
  return new DispatchService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    (extra.ordersService ?? {
      fireOrderStatusLifecycleEvent: jest.fn(),
      maybeConvertReferralForOrder: jest.fn(),
    }) as never,
    undefined,
    extra.courierManager as never,
    undefined,
    undefined,
    database as never,
    flags,
  );
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const dispatchRow = {
  tenantId: TENANT_ID, id: 'd1', orderId: 'o1', courier: 'steadfast',
  courierInvoiceRef: null, consignmentId: 'C1', trackingCode: 'T1',
  trackingUrl: null, status: 'DISPATCHED', courierStatus: null,
  courierStatusAt: null, courierAmount: '150.00', courierCancelRef: null,
  courierCancelAt: null, courierCancelResponse: null,
  courierCancelMode: null, panelCancelConfirmedAt: null,
  panelCancelConfirmedBy: null, credentialSetId: null,
  courierStoreShopId: null, lastSyncedAt: null, handedOverAt: null,
  pickedUpAt: null, deliveredAt: null, productMapping: [], notes: null,
  flaggedAt: null, createdAt: new Date(), updatedAt: new Date(),
  order__id: 'o1', order__displayId: 'ORD-1', order__total: '200.00',
  order__guestName: 'G', order__guestPhone: '01',
  order__courierStatus: null,
};

describe('DispatchService owning closures (packet30-B)', () => {
  it('default off: create + updateStatus stay Prisma', async () => {
    const prisma = {
      dispatch: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValue({
            status: 'DISPATCHED', orderId: 'o1', courier: 'steadfast',
            pickedUpAt: null, deliveredAt: null,
          }),
        create: jest.fn().mockResolvedValue({ id: 'd1' }),
      },
      order: { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
      $transaction: jest.fn(async () => ({ claimed: false, dispatch: { id: 'd1', orderId: 'o1' } })),
    };
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, makeFlags());
    await inTenant(() =>
      svc.create({ orderId: 'o1', courier: 'steadfast', consignmentId: 'C1' } as never),
    );
    expect(prisma.dispatch.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('create enabled: advisory lock, exact collectable, insert+link+shipping one tx', async () => {
    const handler: Handler = (text) => {
      if (text.includes('pg_advisory_xact_lock')) return [{ locked: null }];
      if (text.includes('FROM "Dispatch" d WHERE')) return [];
      if (text.includes('AS amount')) return [{ amount: '150.00' }];
      if (text.includes('SELECT o.id FROM "Order"')) return [{ id: 'o1' }];
      if (text.startsWith('SELECT d.tenant_id')) return [dispatchRow];
      return [{ id: 'x' }];
    };
    const { database, calls } = makeDatabase(handler);
    const svc = makeService({}, database, makeFlags('dispatch.create'), {
      courierManager: { getCollectableAmount: jest.fn() },
    });
    const out = (await inTenant(() =>
      svc.create({
        orderId: 'o1', courier: 'steadfast', consignmentId: ' C1 ',
        trackingCode: 'T1', shippingCost: 60.5,
      } as never),
    )) as never as { courierAmount: { toString(): string }; order: { total: { toString(): string } } };
    expect(out.courierAmount.toString()).toBe('150');
    expect(out.order.total.toString()).toBe('200');
    const insert = calls.find((c) => c.text.startsWith('INSERT INTO "Dispatch"'));
    expect(insert?.params).toContain('150.00');
    expect(insert?.params).toContain('C1');
    const shipping = calls.find((c) => c.text.includes('"shippingCost" = $3::numeric'));
    expect(shipping?.params).toEqual([TENANT_ID, 'o1', '60.5']);
    expect(calls[0].text).toContain('pg_advisory_xact_lock');
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });

  it('create enabled: duplicate branch inserts flagged + log; missing order P2003', async () => {
    const handler: Handler = (text) => {
      if (text.includes('pg_advisory_xact_lock')) return [{ locked: null }];
      if (text.includes('FROM "Dispatch" d WHERE')) {
        return [{ id: 'd0', consignmentId: 'C1', status: 'DISPATCHED' }];
      }
      if (text.includes('SELECT o.id FROM "Order"')) return [{ id: 'o1' }];
      return [{ id: 'x' }];
    };
    const { database, calls } = makeDatabase(handler);
    const svc = makeService({}, database, makeFlags('dispatch.create'));
    const out = (await inTenant(() =>
      svc.create({ orderId: 'o1', courier: 'steadfast', consignmentId: 'C1' } as never),
    )) as never as { duplicate: boolean; flagged: boolean };
    expect(out).toMatchObject({ duplicate: true, flagged: true });
    const log = calls.find((c) => c.text.startsWith('INSERT INTO "CourierDispatchLog"'));
    expect(String(log?.params?.[4])).toContain('Existing: d0 (C1)');

    const missing = makeDatabase((text) =>
      text.includes('SELECT o.id FROM "Order"') ? [] : [{ id: 'x' }],
    );
    await expect(
      inTenant(() =>
        makeService({}, missing.database, makeFlags('dispatch.create')).create({
          orderId: 'nope', courier: 'steadfast',
        } as never),
      ),
    ).rejects.toMatchObject({ code: 'P2003' });
  });

  it('updateStatus enabled: claim + sync intent, lifecycle/referral post-commit', async () => {
    const handler: Handler = (text) => {
      if (text.includes('SELECT d.status::text')) {
        return [{
          status: 'ASSIGNED_TO_RIDER', orderId: 'o1', courier: 'steadfast',
          pickedUpAt: new Date(), deliveredAt: null,
        }];
      }
      if (text.startsWith('UPDATE "Dispatch"')) {
        return [{ ...dispatchRow, status: 'DELIVERED' }];
      }
      if (text.includes('FOR UPDATE OF o')) {
        return [{
          id: 'o1', statusId: 'st-ship', timeline: [], trashedAt: null,
          statusName: 'Shipping',
        }];
      }
      if (text.includes('FROM "Return"')) return [];
      if (text.includes('FROM "OrderStatus"')) return [{ id: 'st-del' }];
      if (text.includes('maxDeliveredAt')) {
        return [{
          timeline: [{ status: 'Delivered', timestamp: new Date().toISOString() }],
          firstDeliveredAt: null, revenueDate: null,
          revenueDateSource: null, maxDeliveredAt: null,
        }];
      }
      return [{ id: 'x' }];
    };
    const { database, calls } = makeDatabase(handler);
    const ordersService = {
      fireOrderStatusLifecycleEvent: jest.fn().mockResolvedValue(undefined),
      maybeConvertReferralForOrder: jest.fn().mockResolvedValue(undefined),
    };
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue({ id: 'o1' }) },
    };
    const svc = makeService(
      prisma, database, makeFlags('dispatch.update-status'), { ordersService },
    );
    const out = (await inTenant(() =>
      svc.updateStatus('d1', 'DELIVERED', 'user-1'),
    )) as never as { status: string };
    expect(out.status).toBe('DELIVERED');
    const claim = calls.find((c) => c.text.startsWith('UPDATE "Dispatch"'));
    expect(claim?.text).toContain('d.status = $3::"DispatchStatus"');
    expect(claim?.text).toContain('"deliveredAt" =');
    expect(ordersService.fireOrderStatusLifecycleEvent).toHaveBeenCalledWith(
      { id: 'o1' }, 'Shipping', 'Delivered',
    );
    expect(ordersService.maybeConvertReferralForOrder).toHaveBeenCalledWith(
      'o1', 'delivered',
    );
  });

  it('updateStatus enabled: invalid transition + unmatched + missing parity', async () => {
    const mk = (row: Record<string, unknown> | null) =>
      makeDatabase((text) =>
        text.includes('SELECT d.status::text') ? (row ? [row] : []) : [],
      );
    const base = {
      status: 'DISPATCHED', orderId: 'o1', courier: 'steadfast',
      pickedUpAt: null, deliveredAt: null,
    };
    await expect(
      inTenant(() =>
        makeService({}, mk(base).database, makeFlags('dispatch.update-status'))
          .updateStatus('d1', 'DELIVERED'),
      ),
    ).rejects.toThrow('Cannot transition from "DISPATCHED" to "DELIVERED"');
    await expect(
      inTenant(() =>
        makeService(
          {}, mk({ ...base, orderId: null }).database,
          makeFlags('dispatch.update-status'),
        ).updateStatus('d1', 'HANDED_OVER'),
      ),
    ).rejects.toThrow('not assigned to an order');
    await expect(
      inTenant(() =>
        makeService({}, mk(null).database, makeFlags('dispatch.update-status'))
          .updateStatus('d1', 'HANDED_OVER'),
      ),
    ).rejects.toThrow('Dispatch not found');
  });

  it('updateStatus enabled: lost claim returns current row, no sync', async () => {
    const handler: Handler = (text) => {
      if (text.includes('SELECT d.status::text')) {
        return [{
          status: 'DISPATCHED', orderId: 'o1', courier: 'steadfast',
          pickedUpAt: null, deliveredAt: null,
        }];
      }
      if (text.startsWith('UPDATE "Dispatch"')) return [];
      if (text.startsWith('SELECT d.tenant_id')) {
        return [{ ...dispatchRow, status: 'HANDED_OVER' }];
      }
      return [];
    };
    const { database } = makeDatabase(handler);
    const ordersService = {
      fireOrderStatusLifecycleEvent: jest.fn(),
      maybeConvertReferralForOrder: jest.fn(),
    };
    const svc = makeService(
      {}, database, makeFlags('dispatch.update-status'), { ordersService },
    );
    const out = (await inTenant(() =>
      svc.updateStatus('d1', 'HANDED_OVER', 'user-1'),
    )) as never as { status: string; panelCancelPending: boolean };
    expect(out.status).toBe('HANDED_OVER');
    expect(out.panelCancelPending).toBe(false);
    expect(ordersService.fireOrderStatusLifecycleEvent).not.toHaveBeenCalled();
  });
});
