import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { OrdersService } from '../orders.service';

/**
 * Packet23-B harder writes (granular 'orders.update' +
 * 'orders.status-transition', flag OFF default). Stock /
 * exactly-once legs pinned Prisma: items-bearing update,
 * product add/remove item, Confirmed/Cancelled/Delivered/
 * Returned/Return Pending/Hold-from-Cancelled targets,
 * caller-tx updateStatus, create(). Golden: packet23b.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = Object.fromEntries(
  [
    'orders.reads',
    'orders.writes',
    'orders.update',
    'orders.status-transition',
  ].map((k) => [k, { owner: 'd', description: 't', expiry: 't' }]),
);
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
function makeDatabase(
  handler: (text: string, params?: unknown[]) => unknown[],
) {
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
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const ORDER_ROW: Record<string, unknown> = {
  tenantId: TENANT_ID,
  id: 'order-1',
  displayId: 'ORD-1',
  kind: 'SALE',
  statusId: 'status-hold',
  customerId: 'cust-1',
  subtotal: '3.35',
  shippingCharge: '100.00',
  discount: '10.00',
  autoDiscount: '0.00',
  total: '3.02',
  timeline: [],
  createdAt: '2026-02-01T10:00:00.000',
  updatedAt: '2026-02-01T10:00:00.000',
};
const STATUS_ROW = {
  tenantId: TENANT_ID,
  id: 'status-hold',
  name: 'Hold',
  color: '#000',
  nextStatuses: [],
  isInitial: false,
  isFinal: false,
  sortOrder: 2,
  createdAt: '2026-02-01T10:00:00.000',
};

function makeService(prisma: unknown, database: unknown, flags: unknown) {
  const args: unknown[] = new Array(36).fill(undefined);
  args[0] = prisma;
  args[7] = { emit: jest.fn() };
  args[19] = {
    processOrderCommissions: jest.fn(),
    reverseForOrder: jest.fn(),
  };
  args[23] = { recordStaffEvent: jest.fn() };
  args[24] = { recordTransition: jest.fn().mockResolvedValue(undefined) };
  args[34] = database;
  args[35] = flags;
  const svc = new (OrdersService as never)(...args) as OrdersService;
  jest
    .spyOn(svc as never, 'invalidateAnalytics' as never)
    .mockResolvedValue(undefined as never);
  jest
    .spyOn(svc as never, 'refreshCodAlert' as never)
    .mockResolvedValue(undefined as never);
  jest
    .spyOn(svc as never, 'postJournalForOrderPayments' as never)
    .mockResolvedValue(undefined as never);
  return { svc, args };
}

const prismaOrder = (extra: Record<string, unknown> = {}) => ({
  id: 'order-1',
  displayId: 'ORD-1',
  trashedAt: null,
  timeline: [],
  statusId: 'status-pending',
  status: { name: 'Pending' },
  customerId: 'cust-1',
  assignedToId: null,
  shippingCharge: 100,
  discount: 0,
  discountType: 'flat',
  shippingCost: null,
  items: [
    {
      id: 'item-1',
      productId: 'prod-1',
      variantId: null,
      quantity: 1,
      price: 3.35,
      addonAmount: 0,
      isManual: false,
      product: { id: 'prod-1', name: 'P', availabilityMode: 'MANAGED_STOCK' },
    },
  ],
  ...extra,
});

describe('orders.update / orders.status-transition (packet23-B)', () => {
  it('default off: updateOrder slice stays Prisma', async () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
      $transaction: jest.fn().mockResolvedValue({ id: 'order-1' }),
    };
    const { database, withTenant } = makeDatabase(() => []);
    const { svc } = makeService(prisma, database, makeFlags());
    await inTenant(() => svc.updateOrder('order-1', { customerNotes: 'x' }));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('orders.update ON: exact percentage totals, tenant $1', async () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
      $transaction: jest.fn(),
    };
    const { database, calls } = makeDatabase((text) => {
      if (text.startsWith('UPDATE "Order"')) return [{ ...ORDER_ROW }];
      if (text.includes('o."shippingCharge"::text'))
        return [
          { shippingCharge: '100.00', discount: '0.00', discountType: 'flat' },
        ];
      if (text.includes('i.price::text') && text.includes('addonAmount'))
        return [{ price: '3.35', quantity: 1, addonAmount: null }];
      return [];
    });
    const { svc } = makeService(prisma, database, makeFlags('orders.update'));
    const out: any = await inTenant(() =>
      svc.updateOrder('order-1', {
        shippingCharge: 0,
        discount: 10,
        discountType: 'percentage',
      }),
    );
    expect(String(out.subtotal)).toBe('3.35');
    expect(String(out.total)).toBe('3.02'); // exact 3.015 HALF_UP once
    const update = calls.find((c) => c.text.startsWith('UPDATE "Order"'));
    expect(update?.params).toContain('3.02');
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('orders.update ON: items/customer/payment branches stay Prisma', async () => {
    for (const dto of [
      { items: [] },
      { customerInfo: { firstName: 'A' } },
      { paymentOptionType: 'CASH_ON_DELIVERY' as const },
    ]) {
      const prisma = {
        order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
        $transaction: jest.fn().mockResolvedValue({ id: 'order-1' }),
      };
      const { database, withTenant } = makeDatabase(() => []);
      const { svc } = makeService(prisma, database, makeFlags('orders.update'));
      await inTenant(() => svc.updateOrder('order-1', dto as never));
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('orders.update ON: manual add item exact stored-price totals', async () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
      $transaction: jest.fn(),
    };
    const { database, calls } = makeDatabase((text) => {
      if (text.startsWith('INSERT INTO "OrderItem"')) return [{ id: 'i9' }];
      if (text.startsWith('UPDATE "Order"'))
        return [{ ...ORDER_ROW, subtotal: '3.03', total: '3.03' }];
      if (text.includes('o."shippingCharge"::text'))
        return [
          { shippingCharge: '0.00', discount: '0.00', discountType: 'flat' },
        ];
      if (text.includes('i.price::text') && text.includes('addonAmount'))
        return [{ price: '1.01', quantity: 3, addonAmount: null }];
      return [];
    });
    const { svc } = makeService(prisma, database, makeFlags('orders.update'));
    const out: any = await inTenant(() =>
      svc.addItem('order-1', {
        isManual: true,
        manualName: 'Gift wrap',
        quantity: 3,
        price: 1.005,
      } as never),
    );
    // Pinned exact divergence: stored 1.01 x3 = 3.03 vs
    // Prisma float subtotal 3.015 -> 3.02.
    expect(String(out.subtotal)).toBe('3.03');
    const insert = calls.find((c) =>
      c.text.startsWith('INSERT INTO "OrderItem"'),
    );
    expect(insert?.params).toContain('1.01');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('orders.update ON: product removeItem stays Prisma; manual removes', async () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
      $transaction: jest.fn().mockResolvedValue({ id: 'order-1' }),
    };
    const { database, withTenant } = makeDatabase(() => []);
    const { svc } = makeService(prisma, database, makeFlags('orders.update'));
    await inTenant(() => svc.removeItem('order-1', 'item-1'));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();

    const manualOrder = prismaOrder({
      items: [
        {
          id: 'item-m',
          productId: null,
          variantId: null,
          quantity: 1,
          price: 50,
          addonAmount: 0,
          isManual: true,
          manualName: 'Wrap',
        },
      ],
    });
    const prisma2 = {
      order: { findFirst: jest.fn().mockResolvedValue(manualOrder) },
      $transaction: jest.fn(),
    };
    const db2 = makeDatabase((text) => {
      if (text.startsWith('DELETE FROM "OrderItem"')) return [{ id: 'item-m' }];
      if (text.startsWith('UPDATE "Order"'))
        return [{ ...ORDER_ROW, subtotal: '0.00', total: '0.00' }];
      if (text.includes('o."shippingCharge"::text'))
        return [
          { shippingCharge: '0.00', discount: '0.00', discountType: 'flat' },
        ];
      if (text.includes('i.price::text') && text.includes('addonAmount'))
        return [];
      return [];
    });
    const { svc: svc2 } = makeService(
      prisma2,
      db2.database,
      makeFlags('orders.update'),
    );
    const out: any = await inTenant(() => svc2.removeItem('order-1', 'item-m'));
    expect(String(out.total)).toBe('0');
    expect(prisma2.$transaction).not.toHaveBeenCalled();
  });

  it('status-transition ON: Pending->Hold conditional + staff + transition id', async () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
      orderStatus: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'status-hold', name: 'Hold' }),
      },
      systemSetting: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(),
    };
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('set_config')) return [{}];
      if (text.startsWith('UPDATE "Order"')) return [{ ...ORDER_ROW }];
      if (text.includes('to_regclass')) return [{ ok: true }];
      if (text.includes('"OrderStatusTransition"')) return [{ id: 'tr-1' }];
      if (text.startsWith('INSERT INTO "OrderStaffEvent"'))
        return [{ id: 'e1' }];
      if (text.includes('FROM "OrderStatus"')) return [{ ...STATUS_ROW }];
      return [];
    });
    const { svc, args } = makeService(
      prisma,
      database,
      makeFlags('orders.status-transition'),
    );
    const out: any = await inTenant(() =>
      svc.updateStatus(
        'order-1',
        { statusId: 'status-hold' } as never,
        'user-1',
      ),
    );
    expect(out.status.name).toBe('Hold');
    const update = calls.find((c) => c.text.startsWith('UPDATE "Order"'));
    expect(update?.text).toContain('o."statusId" = $3');
    expect(update?.params?.slice(0, 3)).toEqual([
      TENANT_ID,
      'order-1',
      'status-pending',
    ]);
    expect(
      calls.some((c) => c.text.startsWith('INSERT INTO "OrderStaffEvent"')),
    ).toBe(true);
    expect((args[24] as any).recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({ transitionId: 'tr-1', toStatus: 'Hold' }),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('status-transition ON: stock targets + caller tx stay Prisma', async () => {
    for (const [name, from] of [
      ['Confirmed', 'Pending'],
      ['Cancelled', 'Pending'],
      ['Delivered', 'Confirmed'],
      ['Return Pending', 'Shipping'],
    ] as const) {
      const prisma = {
        order: {
          findFirst: jest
            .fn()
            .mockResolvedValue(prismaOrder({ status: { name: from } })),
        },
        orderStatus: {
          findFirst: jest.fn().mockResolvedValue({ id: 's-x', name }),
        },
        dispatch: { count: jest.fn().mockResolvedValue(0) },
        payment: { findMany: jest.fn().mockResolvedValue([]) },
        refund: { findMany: jest.fn().mockResolvedValue([]) },
        $transaction: jest.fn().mockResolvedValue({
          id: 'order-1',
          displayId: 'ORD-1',
          status: { name },
        }),
      };
      const { database, withTenant } = makeDatabase(() => []);
      const { svc } = makeService(
        prisma,
        database,
        makeFlags('orders.status-transition'),
      );
      jest
        .spyOn(svc as never, 'assertNoOutstandingForCancel' as never)
        .mockResolvedValue(undefined as never);
      await inTenant(() =>
        svc.updateStatus('order-1', { statusId: 's-x' } as never, 'user-1'),
      );
      expect(withTenant).not.toHaveBeenCalled();
    }
    // Caller tx: even a non-stock target stays Prisma.
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
      orderStatus: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'status-hold', name: 'Hold' }),
      },
      systemSetting: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const { svc } = makeService(
      prisma,
      database,
      makeFlags('orders.status-transition'),
    );
    const tx = {
      order: {
        update: jest.fn().mockResolvedValue({
          id: 'order-1',
          displayId: 'ORD-1',
          status: { name: 'Hold' },
        }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    await inTenant(() =>
      svc.updateStatus(
        'order-1',
        { statusId: 'status-hold' } as never,
        'user-1',
        undefined,
        tx as never,
      ),
    );
    expect(tx.order.update).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('status-transition ON: concurrent change -> Conflict', async () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
      orderStatus: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'status-hold', name: 'Hold' }),
      },
      $transaction: jest.fn(),
    };
    const { database } = makeDatabase((text) =>
      text.includes('set_config') ? [{}] : [],
    );
    const { svc } = makeService(
      prisma,
      database,
      makeFlags('orders.status-transition'),
    );
    await expect(
      inTenant(() =>
        svc.updateStatus(
          'order-1',
          { statusId: 'status-hold' } as never,
          'user-1',
        ),
      ),
    ).rejects.toThrow('changed concurrently');
  });

  it('status-transition ON: submitPaymentProof + transitionOrderStatus', async () => {
    const proofOrder = prismaOrder({
      statusId: 'status-pp',
      status: { name: 'Payment Pending' },
      viewToken: 'tok',
    });
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(proofOrder) },
      orderStatus: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'status-pv', name: 'Payment Verifying' }),
      },
      $transaction: jest.fn(),
    };
    const { database } = makeDatabase((text) => {
      if (text.includes('set_config')) return [{}];
      if (text.startsWith('UPDATE "Order"'))
        return [
          {
            ...ORDER_ROW,
            statusId: 'status-pv',
            paymentStatus: 'PAYMENT_VERIFYING',
          },
        ];
      if (text.includes('to_regclass')) return [{ ok: false }];
      if (text.includes('FROM "OrderStatus"'))
        return [{ ...STATUS_ROW, id: 'status-pv', name: 'Payment Verifying' }];
      return [];
    });
    const { svc } = makeService(
      prisma,
      database,
      makeFlags('orders.status-transition'),
    );
    const out: any = await inTenant(() =>
      svc.submitPaymentProof(
        'order-1',
        { transactionId: 't1' },
        { token: 'tok' },
      ),
    );
    expect(out.status.name).toBe('Payment Verifying');
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const prisma2 = {
      order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
      orderStatus: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'status-recall', name: 'Recall' }),
      },
      $transaction: jest.fn(),
    };
    const db2 = makeDatabase((text) => {
      if (text.includes('set_config')) return [{}];
      if (text.startsWith('UPDATE "Order"'))
        return [{ ...ORDER_ROW, statusId: 'status-recall' }];
      if (text.includes('to_regclass')) return [{ ok: false }];
      return [];
    });
    const { svc: svc2 } = makeService(
      prisma2,
      db2.database,
      makeFlags('orders.status-transition'),
    );
    const res: any = await inTenant(() =>
      svc2.transitionOrderStatus('order-1', 'Recall', 'user-1'),
    );
    expect(res).toEqual({ success: true, from: 'Pending', to: 'Recall' });
    expect(prisma2.$transaction).not.toHaveBeenCalled();
  });

  it('granular isolation: each key flips only its own slice', async () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
      orderStatus: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'status-hold', name: 'Hold' }),
      },
      systemSetting: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn().mockResolvedValue({
        id: 'order-1',
        displayId: 'ORD-1',
        status: { name: 'Hold' },
      }),
    };
    const { database, withTenant } = makeDatabase(() => []);
    const { svc } = makeService(prisma, database, makeFlags('orders.update'));
    await inTenant(() =>
      svc.updateStatus(
        'order-1',
        { statusId: 'status-hold' } as never,
        'user-1',
      ),
    );
    expect(withTenant).not.toHaveBeenCalled();

    const prisma2 = {
      order: { findFirst: jest.fn().mockResolvedValue(prismaOrder()) },
      $transaction: jest.fn().mockResolvedValue({ id: 'order-1' }),
    };
    const db2 = makeDatabase(() => []);
    const { svc: svc2 } = makeService(
      prisma2,
      db2.database,
      makeFlags('orders.status-transition'),
    );
    await inTenant(() => svc2.updateOrder('order-1', { customerNotes: 'x' }));
    expect(db2.withTenant).not.toHaveBeenCalled();
    expect(prisma2.$transaction).toHaveBeenCalledTimes(1);
  });
});
