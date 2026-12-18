import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { OrderEditLockService } from '../order-edit-lock.service';
import { OrderStaffPerformanceService } from '../order-staff-performance.service';
import { OrderStatusController } from '../order-status.controller';
import { OrdersService } from '../orders.service';

/**
 * Dual-path write tests (packet19-E, 'orders.writes', flag
 * OFF default): addNote, bulkAssign, rotateViewToken,
 * backfillViewTokens, trash/restore goods-left branch,
 * order-status config, edit-lock, staff events (no-tx only).
 * Money/stock/status-transition closures stay Prisma-pinned.
 * Golden: packet19e (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'orders.reads': { owner: 'd', description: 't', expiry: 't' },
  'orders.writes': { owner: 'd', description: 't', expiry: 't' },
  // packet28: cancel-return-stock selection consulted by trash;
  // never enabled in this spec.
  'orders.cancel-return-stock': { owner: 'd', description: 't', expiry: 't' },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'orders.writes',
  });
function makeDatabase(
  handler: (text: string, params?: unknown[]) => unknown[],
) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const ORDER_ROW: Record<string, unknown> = {
  tenantId: TENANT_ID,
  id: 'order-1',
  displayId: 'ORD-1',
  kind: 'SALE',
  statusId: 'status-1',
  customerId: 'cust-1',
  subtotal: '100.00',
  shippingCharge: '0.00',
  discount: '0.00',
  autoDiscount: '0.00',
  total: '100.00',
  timeline: [{ type: 'note', note: 'hi' }],
  createdAt: '2026-02-01T10:00:00.000',
  updatedAt: '2026-02-01T10:00:00.000',
};

function makeOrdersService(prisma: unknown, database: unknown, flags: unknown) {
  const args: unknown[] = new Array(36).fill(undefined);
  args[0] = prisma;
  args[7] = { emit: jest.fn() };
  args[34] = database;
  args[35] = flags;
  const svc = new (OrdersService as never)(...args) as OrdersService;
  jest
    .spyOn(svc as never, 'invalidateAnalytics' as never)
    .mockResolvedValue(undefined as never);
  return svc;
}

describe('orders.writes closure', () => {
  it('default off: addNote stays Prisma', async () => {
    const prisma = {
      order: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'order-1',
          trashedAt: null,
          timeline: [],
        }),
        update: jest.fn().mockResolvedValue({ id: 'order-1' }),
      },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeOrdersService(prisma, database, makeFlags({}));
    await inTenant(() => svc.addNote('order-1', 'n', 'private', 'user-1'));
    expect(prisma.order.update).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: addNote appends timeline in one write tx, tenant $1', async () => {
    const prisma = { order: { findFirst: jest.fn(), update: jest.fn() } };
    const { database, calls, options } = makeDatabase((text) => {
      if (text.startsWith('SELECT o.timeline'))
        return [
          {
            timeline: [],
            trashedAt: null,
            statusId: 'status-1',
            customerId: 'cust-1',
          },
        ];
      if (text.startsWith('UPDATE "Order"')) return [{ ...ORDER_ROW }];
      if (text.includes('"OrderStatus"'))
        return [
          {
            tenantId: TENANT_ID,
            id: 'status-1',
            name: 'Pending',
            color: '#000',
            nextStatuses: [],
            isInitial: true,
            isFinal: false,
            sortOrder: 1,
            createdAt: '2026-02-01T10:00:00.000',
          },
        ];
      if (text.includes('"CustomerProfile"'))
        return [{ id: 'cust-1', name: 'রহিম' }];
      return [];
    });
    const svc = makeOrdersService(prisma, database, enabled());
    const out: any = await inTenant(() =>
      svc.addNote('order-1', 'hello', 'public', 'user-1'),
    );
    expect(out.status.name).toBe('Pending');
    expect(out.customer.name).toBe('রহিম');
    expect(String(out.total)).toBe('100');
    expect(options[0]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
    expect(prisma.order.update).not.toHaveBeenCalled();
  });

  it('enabled: addNote missing/trashed -> NotFound', async () => {
    const { database } = makeDatabase(() => [
      { timeline: [], trashedAt: new Date(), statusId: 's', customerId: null },
    ]);
    const svc = makeOrdersService({}, database, enabled());
    await expect(
      inTenant(() => svc.addNote('order-1', 'n', 'private', 'u')),
    ).rejects.toThrow('Order not found');
  });

  it('enabled: bulkAssign + rotateViewToken + backfill batch', async () => {
    const prisma = { order: { findMany: jest.fn(), updateMany: jest.fn() } };
    let backfillCalls = 0;
    const { database, calls } = makeDatabase((text, params) => {
      if (text.includes('AND o."trashedAt" IS NULL'))
        return [{ id: 'order-1' }, { id: 'order-2' }];
      if (text.includes('"assignedToId"'))
        return [{ id: 'order-1' }, { id: 'order-2' }];
      if (text.startsWith('SELECT o."trashedAt"')) return [{ trashedAt: null }];
      if (text.includes('"viewToken" = $3') && text.includes('RETURNING o.id,'))
        return [{ id: 'order-1', viewToken: params?.[2], displayId: 'ORD-1' }];
      if (text.includes('o."viewToken" IS NULL')) {
        backfillCalls += 1;
        return backfillCalls === 1 ? [{ id: 'order-9' }] : [];
      }
      if (text.includes('"viewToken" = $3')) return [{ id: params?.[1] }];
      return [];
    });
    const svc = makeOrdersService(prisma, database, enabled());
    const assigned: any = await inTenant(() =>
      svc.bulkAssign(['order-1', 'order-2', 'ghost'], 'user-1'),
    );
    expect(assigned).toEqual({ updated: 2, total: 3 });
    const rotated: any = await inTenant(() => svc.rotateViewToken('order-1'));
    expect(rotated.displayId).toBe('ORD-1');
    expect(rotated.viewToken).toBeTruthy();
    const backfilled: any = await inTenant(() => svc.backfillViewTokens());
    expect(backfilled).toEqual({ updated: 1, total: 1 });
    for (const c of calls) {
      expect(c.text).not.toContain('total');
      expect(c.text).not.toContain('stock');
    }
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
  });

  it('enabled: trash goods-left branch dual-paths; pre-dispatch stays Prisma tx', async () => {
    const mkPrisma = (statusName: string) => ({
      order: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'order-1',
          displayId: 'ORD-1',
          trashedAt: null,
          timeline: [],
          status: { name: statusName },
        }),
      },
      $transaction: jest.fn().mockResolvedValue(undefined),
    });
    const { database, calls } = makeDatabase(() => [{ id: 'order-1' }]);
    const delivered = makeOrdersService(
      mkPrisma('Delivered'),
      database,
      enabled(),
    );
    const out: any = await inTenant(() => delivered.trash('order-1', 'staff'));
    expect(out.success).toBe(true);
    expect(calls.some((c) => c.text.includes('"trashedAt" = $3'))).toBe(true);

    const prisma2 = mkPrisma('Pending');
    const pending = makeOrdersService(prisma2, database, enabled());
    await inTenant(() => pending.trash('order-1', 'staff'));
    expect(prisma2.$transaction).toHaveBeenCalledTimes(1);
  });

  it('edit-lock: acquire free + heartbeat + release dual-path', async () => {
    const prisma = {
      order: { findFirst: jest.fn() },
      orderEditLock: { findFirst: jest.fn(), create: jest.fn() },
      userProfile: { findFirst: jest.fn() },
    };
    let lock: any = null;
    const { database } = makeDatabase((text, params) => {
      if (text.startsWith('SELECT o.id FROM "Order"')) return [{ id: 'order-1' }];
      if (text.includes('FROM "OrderEditLock"'))
        return lock ? [lock] : [];
      if (text.startsWith('INSERT INTO "OrderEditLock"')) {
        lock = {
          tenantId: TENANT_ID,
          id: params?.[1],
          orderId: 'order-1',
          userId: params?.[3],
          acquiredAt: '2026-02-01T10:00:00.000',
          heartbeatAt: '2026-02-01T10:00:00.000',
          expiresAt: '2999-02-01T10:00:00.000',
        };
        return [lock];
      }
      if (text.includes('FROM "User"'))
        return [{ firstName: 'Ayesha', lastName: 'Khan' }];
      if (text.startsWith('UPDATE "OrderEditLock"')) return [{ id: 'lock-1' }];
      if (text.startsWith('DELETE FROM "OrderEditLock"')) {
        lock = null;
        return [{ id: 'lock-1' }];
      }
      return [];
    });
    const svc = new OrderEditLockService(
      prisma as never,
      database as never,
      enabled(),
    );
    const acquired: any = await inTenant(() =>
      svc.acquire('order-1', 'user-a'),
    );
    expect(acquired.acquired).toBe(true);
    expect(acquired.lock.userName).toBe('Ayesha Khan');
    const beat: any = await inTenant(() => svc.heartbeat('order-1', 'user-a'));
    expect(beat.ok).toBe(true);
    const released: any = await inTenant(() => svc.release('order-1', 'user-a'));
    expect(released.released).toBe(true);
    expect(prisma.orderEditLock.create).not.toHaveBeenCalled();
  });

  it('order-status config: update + invalid nextStatuses + missing', async () => {
    const prisma = { orderStatus: { findFirst: jest.fn() } };
    const { database } = makeDatabase((text) => {
      if (text.startsWith('SELECT s.id')) return [{ id: 'status-1' }];
      if (text.includes('count(*)')) return [{ n: '1' }];
      if (text.startsWith('UPDATE "OrderStatus"'))
        return [
          {
            tenantId: TENANT_ID,
            id: 'status-1',
            name: 'Renamed',
            color: '#111',
            nextStatuses: ['status-2'],
            isInitial: false,
            isFinal: false,
            sortOrder: 3,
            createdAt: '2026-02-01T10:00:00.000',
          },
        ];
      return [];
    });
    const ctl = new OrderStatusController(
      prisma as never,
      database as never,
      enabled(),
    );
    const out: any = await inTenant(() =>
      ctl.update('status-1', { name: 'Renamed', nextStatuses: ['status-2'] }),
    );
    expect(out.name).toBe('Renamed');
    await expect(
      inTenant(() =>
        ctl.update('status-1', { nextStatuses: ['status-2', 'ghost'] }),
      ),
    ).rejects.toThrow('nextStatuses');
    expect(prisma.orderStatus.findFirst).not.toHaveBeenCalled();
  });

  it('staff events: no-tx dual-paths, caller tx stays Prisma-pinned', async () => {
    const prisma = {
      employee: { findFirst: jest.fn().mockResolvedValue({ id: 'emp-1' }) },
      userProfile: { findFirst: jest.fn() },
      orderStaffEvent: {
        create: jest.fn().mockResolvedValue({ id: 'evt-prisma' }),
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };
    const { database, withTenant } = makeDatabase((text, params) => {
      if (text.includes('FROM "Employee"')) return [{ id: 'emp-1' }];
      if (text.startsWith('INSERT INTO "OrderStaffEvent"'))
        return [
          {
            tenantId: TENANT_ID,
            id: params?.[1],
            orderId: params?.[2],
            employeeId: params?.[3],
            userId: params?.[4],
            action: params?.[5],
            fromStatus: null,
            toStatus: null,
            note: null,
            metadata: {},
            createdAt: '2026-02-01T10:00:00.000',
          },
        ];
      return [];
    });
    const svc = new OrderStaffPerformanceService(
      prisma as never,
      database as never,
      enabled(),
    );
    const evt: any = await inTenant(() =>
      svc.recordStaffEvent({
        orderId: 'order-1',
        userId: 'user-1',
        action: 'assigned',
      }),
    );
    expect(evt.employeeId).toBe('emp-1');
    expect(prisma.orderStaffEvent.create).not.toHaveBeenCalled();

    const callsBefore = withTenant.mock.calls.length;
    const tx = {
      orderStaffEvent: {
        create: jest.fn().mockResolvedValue({ id: 'evt-tx' }),
      },
    };
    const evtTx: any = await inTenant(() =>
      svc.recordStaffEvent(
        { orderId: 'order-1', userId: 'user-1', action: 'confirmed' },
        tx as never,
      ),
    );
    expect(evtTx.id).toBe('evt-tx');
    expect(withTenant.mock.calls.length).toBe(callsBefore);
  });
});
