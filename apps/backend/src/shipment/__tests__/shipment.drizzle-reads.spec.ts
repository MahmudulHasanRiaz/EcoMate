import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ShipmentService } from '../shipment.service';

/**
 * Dual-path read tests (packet16-E, hr-schedule pattern).
 * Fakes prove flag selection, SQL/params and shape — NOT
 * golden proof (real-DB golden owed before flag-on).
 * 'shipment.reads' is not yet in the shipped registry;
 * parent packet adds registry + env pass-throughs.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'shipment.reads': {
    owner: 'drizzle-migration',
    description: 'Shipment read closures served by Drizzle.',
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
    DRIZZLE_CLOSURES: 'shipment.reads',
  });

function makePrisma() {
  return {
    order: { findFirst: jest.fn() },
    shipment: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest.fn(),
    },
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

const shipmentRow = {
  tenantId: TENANT_ID,
  id: 'ship-1',
  orderId: 'order-1',
  trackingNo: 'TRK-1',
  courier: 'steadfast',
  status: 'pending',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-01T10:00:00.000Z'),
};

const orderRow = {
  tenantId: TENANT_ID,
  id: 'order-1',
  displayId: 'ORD-1',
  kind: 'SALE',
  customerId: 'cust-1',
  statusId: 'status-1',
  subtotal: '1000.00',
  shippingCharge: '60.00',
  discount: '0.00',
  discountType: 'flat',
  autoDiscount: '0.00',
  total: '1060.00',
  paymentStatus: 'UNPAID',
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
  cust__id: 'cust-1',
  cust__name: 'Ayesha Rahman',
  cust__email: 'ayesha@example.com',
  cust__phone: '01700000000',
};

const itemRow = {
  tenantId: TENANT_ID,
  id: 'item-1',
  orderId: 'order-1',
  productId: 'prod-1',
  quantity: 2,
  price: '500.00',
  createdAt: new Date('2026-12-01T09:00:00.000Z'),
  prod__id: 'prod-1',
  prod__name: 'Panjabi',
  prod__images: ['a.jpg'],
};

describe('ShipmentService closure-flag selection', () => {
  it('flag off: Prisma path, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = new ShipmentService(
      prisma as never,
      database as never,
      makeFlags({}) as never,
    );
    await expect(
      inTenant(() => svc.findAll({ page: 1, perPage: 10 })),
    ).resolves.toMatchObject({ data: [], meta: { total: 0 } });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.shipment.findMany).toHaveBeenCalled();
    expect(prisma.shipment.count).toHaveBeenCalled();
  });

  it('flag on: findAll page/count + hydration, exact shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [shipmentRow],
      [{ total: '21' }],
      [orderRow],
      [itemRow],
    ]);
    const svc = new ShipmentService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const result = await inTenant(() =>
      svc.findAll({
        page: 2,
        perPage: 10,
        search: 'TRK_%',
        courier: 'stead',
        status: 'pending',
      }),
    );
    expect(result.meta).toEqual({
      total: 21,
      page: 2,
      perPage: 10,
      totalPages: 3,
    });
    expect(prisma.shipment.findMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(
      TENANT_ID,
      expect.any(Function),
      { accessMode: 'read-only', operationClass: 'read' },
    );
    const [sql, params] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('s.tenant_id = $1');
    expect(sql).toContain(`ILIKE $2 ESCAPE '\\'`);
    expect(sql).toContain('ORDER BY s."createdAt" DESC, s.id ASC');
    // Search wildcards escaped: literal TRK_% only.
    expect(params).toEqual([
      TENANT_ID,
      '%TRK\\_\\%%',
      '%stead%',
      'pending',
      10,
      10,
    ]);
    const [countSql, countParams] = query.mock.calls[1] as unknown as [
      string,
      unknown[],
    ];
    expect(countSql).toContain('count(*)::text');
    expect(countParams).toEqual(params.slice(0, 4));

    const shipment = result.data[0] as Record<string, any>;
    expect(shipment.allowedTransitions).toEqual(['shipped', 'cancelled']);
    expect(shipment.order.displayId).toBe('ORD-1');
    expect(shipment.order.total).toBeInstanceOf(Prisma.Decimal);
    expect(shipment.order.total.toString()).toBe('1060');
    expect(shipment.order.createdAt).toBeInstanceOf(Date);
    expect(shipment.order.customer).toEqual({
      id: 'cust-1',
      name: 'Ayesha Rahman',
      email: 'ayesha@example.com',
      phone: '01700000000',
    });
    expect(shipment.order.items).toHaveLength(1);
    expect(shipment.order.items[0].price).toBeInstanceOf(Prisma.Decimal);
    expect(shipment.order.items[0].product).toEqual({
      id: 'prod-1',
      name: 'Panjabi',
      images: ['a.jpg'],
    });
    // Child queries are tenant-bound ANY($ids), never N+1.
    const [orderSql, orderParams] = query.mock.calls[2] as unknown as [
      string,
      unknown[],
    ];
    expect(orderSql).toContain('c.tenant_id = $1');
    expect(orderSql).toContain('o.id = ANY($2::text[])');
    expect(orderParams).toEqual([TENANT_ID, ['order-1']]);
  });

  it('flag on: findByOrderId hydrates; missing -> NotFound', async () => {
    const { database } = makeDatabase([
      [shipmentRow],
      [orderRow],
      [itemRow],
    ]);
    const svc = new ShipmentService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    const result = await inTenant(() => svc.findByOrderId('order-1'));
    expect((result as Record<string, any>).order.id).toBe('order-1');

    const missing = new ShipmentService(
      makePrisma() as never,
      makeDatabase([[]]).database as never,
      enabled() as never,
    );
    await expect(
      inTenant(() => missing.findByOrderId('nope')),
    ).rejects.toThrow(NotFoundException);
  });

  it('flag on but unwired database: throws, no silent Prisma', async () => {
    const svc = new ShipmentService(
      makePrisma() as never,
      undefined,
      enabled() as never,
    );
    await expect(
      inTenant(() => svc.findAll({ page: 1, perPage: 10 })),
    ).rejects.toThrow(/not wired/);
  });
});
