import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ExchangeService } from '../exchange.service';

/**
 * Dual-path read tests (packet16-F, hr-schedule pattern). Fakes
 * prove flag selection, SQL/params and shape — NOT golden proof
 * (real-DB golden owed before flag-on). 'exchange.reads' is not
 * in the shipped registry yet; the coordinator registers it +
 * env in the packet16 integration, so the spec supplies its own
 * registry entry.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'exchange.reads': {
    owner: 'drizzle-migration',
    description: 'Exchange module read closures served by Drizzle.',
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
    DRIZZLE_CLOSURES: 'exchange.reads',
  });
const disabled = () => makeFlags({});

function makePrisma() {
  return {
    order: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'order-1',
        displayId: 'ORD-1',
        kind: 'SALE',
        total: '2000.00',
        trashedAt: null,
      }),
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest
        .fn()
        .mockResolvedValue({ _sum: { exchangedCreditAmount: '250.00' } }),
    },
    payment: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: '1000.00' } }),
    },
    refund: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: '100.00' } }),
    },
    return: { findMany: jest.fn().mockResolvedValue([]) },
    dispatch: { findMany: jest.fn().mockResolvedValue([]) },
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
  return new ExchangeService(
    prisma,
    {} as never,
    { emit: jest.fn() } as never,
    {} as never,
    {} as never,
    database,
    flags,
  );
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('ExchangeService closure-flag selection', () => {
  it('flag off: preview stays on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, disabled());
    const preview = await inTenant(() => svc.getSettlementPreview('order-1'));
    expect(preview.creditAvailable).toBe(650);
    expect(prisma.order.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on: preview sums via SQL with identical arithmetic', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase((sql) => {
      if (sql.includes('FROM "Order"') && sql.includes('total::text')) {
        return [
          {
            id: 'order-1',
            displayId: 'ORD-1',
            kind: 'SALE',
            total: '2000.00',
            trashedAt: null,
          },
        ];
      }
      if (sql.includes('FROM "Payment"')) return [{ total: '1000.00' }];
      if (sql.includes('exchangedCreditAmount')) return [{ total: '250.00' }];
      if (sql.includes('FROM "Refund"')) return [{ total: '100.00' }];
      return [];
    });
    const svc = makeService(prisma, database, enabled());
    const preview = await inTenant(() => svc.getSettlementPreview('order-1'));
    expect(prisma.order.findFirst).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    for (const [sql] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
    }
    expect(preview).toEqual({
      orderId: 'order-1',
      displayId: 'ORD-1',
      orderTotal: 2000,
      originalPaid: 650,
      creditAvailable: 650,
    });
  });

  it('flag on: trashed/missing preview order throws NotFound', async () => {
    const { database } = makeDatabase((sql) =>
      sql.includes('total::text')
        ? [
            {
              id: 'order-1',
              displayId: 'ORD-1',
              kind: 'SALE',
              total: '2000.00',
              trashedAt: new Date(),
            },
          ]
        : [{ total: null }],
    );
    const svc = makeService(makePrisma(), database, enabled());
    await expect(
      inTenant(() => svc.getSettlementPreview('order-1')),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('flag on: readiness assembles children/items/attrs/returns/dispatches', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase((sql) => {
      if (sql.includes('"exchangeOfOrderId"')) {
        return [{ id: 'ex-1', displayId: 'Ex-1' }];
      }
      if (sql.includes('FROM "OrderItem"')) {
        return [
          {
            orderId: 'ex-1',
            productId: 'p-1',
            variantId: 'v-1',
            quantity: 2,
            price: '500.00',
            product__id: 'p-1',
            product__name: 'Panjabi',
            product__sku: 'PJ-1',
            product__images: ['a.jpg'],
            variant__id: 'v-1',
            variant__sku: 'PJ-1-M',
            variant__image: null,
            variant__images: [],
          },
        ];
      }
      if (sql.includes('ProductVariantAttributeValue')) {
        return [
          {
            variantId: 'v-1',
            value: 'M',
            hexCode: null,
            attribute__name: 'Size',
          },
        ];
      }
      if (sql.includes('FROM "Return"')) {
        return [{ id: 'ret-1', displayId: 'RET-1', status: 'RECEIVED' }];
      }
      if (sql.includes('FROM "Dispatch"')) {
        return [{ orderId: 'ex-1', status: 'DELIVERED' }];
      }
      return [];
    });
    const svc = makeService(prisma, database, enabled());
    const readiness = await inTenant(() => svc.getExchangeReadiness('order-1'));
    expect(prisma.order.findMany).not.toHaveBeenCalled();
    expect(readiness.linked).toBe(true);
    expect(readiness.exchangeDelivered).toBe(true);
    expect(readiness.returnArrived).toBe(true);
    expect(readiness.canConfirmReturned).toBe(true);
    expect(readiness.exchanges[0].items[0]).toMatchObject({
      productName: 'Panjabi',
      variantSku: 'PJ-1-M',
      quantity: 2,
      price: 500,
      variantAttributes: [{ value: 'M', hexCode: null, attributeName: 'Size' }],
    });
    expect(readiness.returns).toEqual([
      { id: 'ret-1', displayId: 'RET-1', status: 'RECEIVED' },
    ]);
  });

  it('flag on: unlinked readiness reports linked=false', async () => {
    const { database } = makeDatabase(() => []);
    const svc = makeService(makePrisma(), database, enabled());
    const readiness = await inTenant(() => svc.getExchangeReadiness('order-1'));
    expect(readiness.linked).toBe(false);
    expect(readiness.canConfirmReturned).toBe(true);
  });

  it('flag on but unwired: throws instead of silently serving Prisma', async () => {
    const svc = makeService(makePrisma(), undefined, enabled());
    await expect(
      inTenant(() => svc.getSettlementPreview('order-1')),
    ).rejects.toThrow('exchange.reads');
  });

  it('flag on: findById stays Prisma pinned (post-write read)', async () => {
    const prisma = makePrisma();
    prisma.order.findFirst.mockResolvedValue({
      id: 'ex-1',
      trashedAt: null,
    });
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, enabled());
    const found = await inTenant(() => svc.findById('ex-1'));
    expect(found.id).toBe('ex-1');
    expect(prisma.order.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});
