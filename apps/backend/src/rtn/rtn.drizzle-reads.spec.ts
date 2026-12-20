import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { RtnService } from './rtn.service';
import { toPrismaDecimal } from './rtn-drizzle.repository';

/**
 * Dual-path read tests (packet13-B, tags pattern). Selection
 * goes through the closure-flag system only ('rtn.reads');
 * these tests build a real ClosureFlagsService from env
 * objects with an injected registry (the shipped registry
 * entry lands in the coordinator integration packet — until
 * then the flag is unknown there and production fails to
 * Prisma). Fakes only for Prisma/DatabaseService: these
 * prove flag selection, SQL/parameter shape and row mapping
 * — NOT golden equivalence (DEC-22), which lives in
 * test/golden/packet13b-rtn-settings.golden.spec.ts.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const REGISTERED = {
  'rtn.reads': {
    owner: 'drizzle-migration',
    description: 'RTN read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the RTN Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

const enabledFlags = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'rtn.reads',
  });

function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}

const previewRaw = {
  id: 'rtn-1',
  displayId: 'RTN-1001',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  returnedAt: null,
  statusName: 'Return Pending',
  itemsCount: '2',
};

/** Full-order raw row: Decimal fields as ::text wire strings. */
function orderRaw(prefix = '', overrides: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {};
  const set = (k: string, v: unknown) => {
    row[`${prefix}${k}`] = v;
  };
  set('tenantId', TENANT_ID);
  set('id', prefix ? 'orig-1' : 'rtn-1');
  set('displayId', prefix ? 'ORD-1001' : 'RTN-1001');
  set('kind', prefix ? 'SALE' : 'RETURN');
  set('returnOfOrderId', prefix ? null : 'orig-1');
  set('statusId', 'status-1');
  set('subtotal', '1500.50');
  set('shippingCharge', '0.00');
  set('discount', '0.00');
  set('discountType', 'flat');
  set('autoDiscount', '0.00');
  set('total', '1500.50');
  set('timeline', []);
  set('ingestFlags', []);
  set('paymentStatus', 'PAYMENT_PENDING');
  set('trashedAt', null);
  set('createdAt', new Date('2026-12-01T10:00:00.000Z'));
  set('updatedAt', new Date('2026-12-02T10:00:00.000Z'));
  for (const [k, v] of Object.entries(overrides)) set(k, v);
  return row;
}

function statusRaw(prefix: string, name: string) {
  return {
    [`${prefix}tenantId`]: TENANT_ID,
    [`${prefix}id`]: 'status-1',
    [`${prefix}name`]: name,
    [`${prefix}color`]: '#6B7280',
    [`${prefix}nextStatuses`]: [],
    [`${prefix}isInitial`]: false,
    [`${prefix}isFinal`]: false,
    [`${prefix}sortOrder`]: 0,
    [`${prefix}createdAt`]: new Date('2026-11-01T10:00:00.000Z'),
  };
}

const detailRaw = {
  ...orderRaw(),
  ...statusRaw('status__', 'Return Pending'),
  ...orderRaw('returnOf__'),
  ...statusRaw('returnStatus__', 'Delivered'),
};

const itemRaw = {
  tenantId: TENANT_ID,
  id: 'item-1',
  orderId: 'rtn-1',
  productId: 'prod-1',
  variantId: null,
  comboId: null,
  comboSelection: null,
  customization: null,
  addonAmount: null,
  quantity: 2,
  price: '750.25',
  costSnapshot: null,
  isManual: false,
  managedStockReserved: false,
  managedStockDeducted: false,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  product__id: 'prod-1',
  product__name: 'পাঞ্জাবি',
  product__sku: 'P-1',
  product__images: ['a.jpg'],
  variant__id: null,
  variant__sku: null,
  combo__id: null,
  combo__name: null,
};

function makePrisma() {
  return {
    order: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'prisma-rtn',
        displayId: 'RTN-9',
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        returnedAt: null,
        trashedAt: null,
        status: { name: 'Return Pending' },
        _count: { items: 1 },
      }),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
}

/** Fake DatabaseService serving queued row sets per query. */
function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 0 ? queue.shift() : [],
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

function makeService(prisma: unknown, database: unknown, flags?: unknown) {
  return new RtnService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    database as never,
    flags as never,
  );
}

describe('toPrismaDecimal', () => {
  it('builds Prisma.Decimal from the exact string, refuses numbers', () => {
    const value = toPrismaDecimal('1500.50');
    expect(value).toBeInstanceOf(Prisma.Decimal);
    expect(value.toString()).toBe('1500.5');
    expect(() => toPrismaDecimal(1500.5)).toThrow(/non-string/);
  });
});

describe('RtnService closure-flag read selection', () => {
  it('default off: all three reads stay on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const service = makeService(prisma, database, makeFlags({}));

    await expect(service.findForOriginalOrder('orig-1')).resolves.toEqual({
      id: 'prisma-rtn',
      displayId: 'RTN-9',
      status: 'Return Pending',
      itemCount: 1,
    });
    expect(prisma.order.findFirst).toHaveBeenCalledWith({
      where: { returnOfOrderId: 'orig-1', returnedAt: null },
      include: { status: true, _count: { select: { items: true } } },
      orderBy: { createdAt: 'desc' },
    });
    await expect(service.findAllForOriginalOrder('orig-1')).resolves.toEqual(
      [],
    );
    expect(prisma.order.findMany).toHaveBeenCalled();
    await expect(service.findById('rtn-1')).resolves.toMatchObject({
      id: 'prisma-rtn',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const service = makeService(prisma, database, undefined);
    await service.findForOriginalOrder('orig-1');
    expect(prisma.order.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master switch off: Prisma path even with closure listed', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURES: 'rtn.reads' }),
    );
    await inTenant(() => service.findForOriginalOrder('orig-1'));
    expect(prisma.order.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: preview reads via withTenant read-only, tenant_id=$1, exact shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([[previewRaw]]);
    const service = makeService(prisma, database, enabledFlags());

    await expect(
      inTenant(() => service.findForOriginalOrder('orig-1')),
    ).resolves.toEqual({
      id: 'rtn-1',
      displayId: 'RTN-1001',
      status: 'Return Pending',
      itemCount: 2,
    });
    expect(prisma.order.findFirst).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('o.tenant_id = $1');
    expect(sql).toContain('o."returnOfOrderId" = $2');
    expect(sql).toContain('o."returnedAt" IS NULL');
    expect(sql).toContain('oi.tenant_id = $1');
    expect(params).toEqual([TENANT_ID, 'orig-1']);
  });

  it('enabled: findAll maps createdAt/isOpen, no returnedAt filter', async () => {
    const prisma = makePrisma();
    const closed = {
      ...previewRaw,
      id: 'rtn-0',
      returnedAt: new Date('2026-11-20T10:00:00.000Z'),
      statusName: 'Returned',
    };
    const { database, query } = makeDatabase([[previewRaw, closed]]);
    const service = makeService(prisma, database, enabledFlags());

    const rows = await inTenant(() =>
      service.findAllForOriginalOrder('orig-1'),
    );
    expect(rows).toEqual([
      {
        id: 'rtn-1',
        displayId: 'RTN-1001',
        status: 'Return Pending',
        itemCount: 2,
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        isOpen: true,
      },
      {
        id: 'rtn-0',
        displayId: 'RTN-1001',
        status: 'Returned',
        itemCount: 2,
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        isOpen: false,
      },
    ]);
    expect(query.mock.calls[0][0]).not.toContain('IS NULL');
  });

  it('enabled: findById assembles order/status/original/items with Decimals', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[detailRaw], [itemRaw]]);
    const service = makeService(prisma, database, enabledFlags());

    const rtn: any = await inTenant(() => service.findById('rtn-1'));
    expect(rtn.id).toBe('rtn-1');
    expect(rtn.tenantId).toBe(TENANT_ID);
    expect(rtn.total).toBeInstanceOf(Prisma.Decimal);
    expect(rtn.total.toString()).toBe('1500.5');
    expect(rtn.partialAmount).toBeNull();
    expect(rtn.createdAt).toBeInstanceOf(Date);
    expect(rtn.status.name).toBe('Return Pending');
    expect(rtn.returnOfOrder.id).toBe('orig-1');
    expect(rtn.returnOfOrder.status.name).toBe('Delivered');
    expect(rtn.items).toHaveLength(1);
    expect(rtn.items[0].price.toString()).toBe('750.25');
    expect(rtn.items[0].product).toEqual({
      id: 'prod-1',
      name: 'পাঞ্জাবি',
      sku: 'P-1',
      images: ['a.jpg'],
    });
    expect(rtn.items[0].variant).toBeNull();
    expect(rtn.items[0].combo).toBeNull();
    // Key order: scalars, then status, returnOfOrder, items.
    const keys = Object.keys(rtn);
    expect(keys.indexOf('status')).toBeLessThan(keys.indexOf('returnOfOrder'));
    expect(keys.indexOf('returnOfOrder')).toBeLessThan(keys.indexOf('items'));
    expect(query.mock.calls[0][0]).toContain('o.tenant_id = $1');
    expect(query.mock.calls[1][0]).toContain('oi.tenant_id = $1');
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID, 'rtn-1']);
  });

  it('enabled: missing RTN throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([[]]);
    const service = makeService(prisma, database, enabledFlags());
    await expect(
      inTenant(() => service.findById('nope')),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('enabled but DatabaseService unwired: throws, never silent Prisma', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, enabledFlags());
    await expect(
      inTenant(() => service.findForOriginalOrder('orig-1')),
    ).rejects.toThrow(/not wired into RtnModule/);
    expect(prisma.order.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: Prisma path', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'rtn.reads',
        DRIZZLE_CLOSURE_RTN_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => service.findForOriginalOrder('orig-1'));
    expect(prisma.order.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('Drizzle error surfaces, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const database = {
      withTenant: jest.fn().mockRejectedValue(new Error('pg down')),
    };
    const service = makeService(prisma, database, enabledFlags());
    await expect(
      inTenant(() => service.findForOriginalOrder('orig-1')),
    ).rejects.toThrow('pg down');
    expect(prisma.order.findFirst).not.toHaveBeenCalled();
  });
});
