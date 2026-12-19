import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { OrdersService } from '../orders.service';
import { OrderStaffPerformanceService } from '../order-staff-performance.service';
import {
  escapeLikePattern,
  mapOrderRow,
  toPrismaDecimal,
} from '../orders-drizzle.repository';

/**
 * Dual-path read tests (packet10, products pattern).
 * Selection goes through the closure-flag system only
 * ('orders.reads'); these tests build a real
 * ClosureFlagsService from env objects so the matrix below
 * is the production selection logic, not a stub.
 *
 * Scope under test: findAll, findMyOrders, findMyOrderById,
 * bulkOrders, getRemainingFulfillment, getStaff profile
 * read, public phone/displayId/viewToken lookups and the
 * staff-performance reads flip. findOne detail and every
 * write (asserted via rotateViewToken) stay on Prisma even
 * with the closure enabled.
 *
 * 'orders.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the packet10
 * integration packet, which this batch must not touch.
 * Every test therefore passes an injected registry
 * containing the key; there is deliberately no
 * real-shipped-registry test. Fakes only for
 * Prisma/DatabaseService/central-auth: these prove flag
 * selection, SQL/parameter shape and row-shape logic —
 * they are NOT golden/equivalence proof against a real DB
 * (DEC-22), which must pass before the flag is turned on
 * anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');
const UPDATED = new Date('2026-12-02T11:30:00.000Z');

/** Raw tx.query order row: Decimals as ::text strings. */
function rawOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT_ID,
    id: 'order-1',
    displayId: 'ORD-261201-0001',
    kind: 'SALE',
    returnOfOrderId: null,
    exchangeOfOrderId: null,
    exchangeScope: null,
    returnedAt: null,
    firstDeliveredAt: null,
    revenueDate: null,
    revenueDateSource: null,
    stockRestored: false,
    customerId: 'cust-1',
    statusId: 'status-1',
    subtotal: '1500.50',
    shippingCharge: '60.00',
    discount: '0.00',
    discountType: 'flat',
    autoDiscount: '0.00',
    autoDiscountBreakdown: null,
    total: '1560.50',
    shippingAddress: { address: 'House 1', city: 'Dhaka', zone: 'Mirpur' },
    billingAddress: {},
    customerNotes: null,
    officeNotes: null,
    courierService: 'steadfast',
    courierConsignmentId: 'CN-1',
    courierTrackingCode: 'TC-1',
    courierStatus: null,
    assignedToId: 'user-1',
    assignedAt: CREATED,
    timeline: [{ status: 'Pending', timestamp: CREATED.toISOString() }],
    createdAt: CREATED,
    updatedAt: UPDATED,
    guestName: 'Guest One',
    guestPhone: '+8801712121213',
    secondaryPhone: null,
    customerEmail: null,
    customerPhone: '+8801712121213',
    customerFirstName: 'Guest',
    customerLastName: 'One',
    customerCity: 'Dhaka',
    customerState: null,
    customerZip: null,
    customerCountry: null,
    paymentOptionType: 'CASH_ON_DELIVERY',
    source: 'WEBSITE',
    salesChannel: 'WEBSITE',
    sourcePlatform: null,
    sourceType: null,
    sourceEntity: null,
    channel: 'WEBSITE',
    channelEntity: null,
    sourceSlug: null,
    acquisitionType: null,
    channelMappedAt: null,
    posSessionId: null,
    idempotencyKey: null,
    paymentStatus: 'UNPAID',
    paymentProof: null,
    partialAmount: null,
    viewToken: 'token-1',
    trackingSessionId: null,
    selectedShippingOptionId: null,
    shippingChargeOverridden: false,
    shippingCost: null,
    shippingCostSource: null,
    trashedAt: null,
    exchangedCreditAmount: null,
    settlementStatus: null,
    settlementDelta: null,
    settlementSettledAt: null,
    ipAddress: null,
    userAgent: null,
    attribution: null,
    salesChannelType: null,
    showroomId: null,
    marketingChannel: null,
    storeId: null,
    externalOrderId: null,
    ingestFlags: [],
    storeMetadata: null,
    ...overrides,
  };
}

const rawStatusJoin = {
  status__tenantId: TENANT_ID,
  status__id: 'status-1',
  status__name: 'Pending',
  status__color: '#6B7280',
  status__nextStatuses: [],
  status__isInitial: true,
  status__isFinal: false,
  status__sortOrder: 0,
  status__createdAt: CREATED,
};

function rawListRow() {
  return {
    ...rawOrderRow(),
    cust__id: 'cust-1',
    cust__name: 'Customer One',
    cust__email: 'c@example.com',
    cust__phone: '+8801712121213',
    ...rawStatusJoin,
    show__id: null,
    show__name: null,
    assignee__id: 'user-1',
    assignee__firstName: 'Staff',
    assignee__lastName: 'One',
    exch__id: null,
    exch__displayId: null,
    ret__id: null,
    ret__displayId: null,
    lock__tenantId: null,
    lock__id: null,
    lock__orderId: null,
    lock__userId: null,
    lock__acquiredAt: null,
    lock__heartbeatAt: null,
    lock__expiresAt: null,
    lockuser__firstName: null,
    lockuser__lastName: null,
    returnsCount: '2',
    exchangesCount: '1',
  };
}

const rawItemRow = {
  tenantId: TENANT_ID,
  id: 'item-1',
  orderId: 'order-1',
  productId: 'prod-1',
  variantId: null,
  comboId: null,
  comboSelection: null,
  customization: null,
  addonAmount: null,
  addonCostAmount: null,
  quantity: 2,
  price: '750.25',
  costSnapshot: null,
  costType: null,
  isManual: false,
  manualName: null,
  skuSnapshot: 'SKU-1',
  managedStockReserved: true,
  managedStockDeducted: false,
  sourceWarehouseId: null,
  sourceOrderItemId: null,
  createdAt: CREATED,
  prod__id: 'prod-1',
  prod__name: 'Panjabi',
  prod__images: ['a.jpg'],
  prod__slug: 'panjabi',
  prod__sku: 'SKU-1',
};

const rawPaymentRow = {
  tenantId: TENANT_ID,
  id: 'pay-1',
  orderId: 'order-1',
  gatewayCode: 'cod',
  accountId: null,
  amount: '500.00',
  transactionId: null,
  providerPaymentId: null,
  screenshot: null,
  account: null,
  recordedBy: null,
  submittedBy: null,
  recordedAt: CREATED,
  status: 'PAID',
  verifiedBy: null,
  verifiedAt: null,
  verificationSource: null,
  notes: null,
  feeAmount: null,
  sourceOrderId: null,
  appliedCreditAmount: null,
  sourcePaymentId: null,
  journalEntryId: null,
  reversalJournalEntryId: null,
  createdAt: CREATED,
  ver__id: null,
  ver__firstName: null,
  ver__lastName: null,
};

function makePrisma() {
  return {
    order: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(7),
      groupBy: jest
        .fn()
        .mockResolvedValue([{ statusId: 'status-1', _count: 7 }]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest
        .fn()
        .mockResolvedValue({
          id: 'order-1',
          viewToken: 'new',
          displayId: 'ORD-1',
        }),
    },
    userProfile: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
}

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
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

const REGISTERED = {
  // packet19-E: orders.writes proposed for integration;
  // registered here so the write selector resolves (off).
  'orders.writes': {
    owner: 'drizzle-migration',
    description: 'Orders safe write closures (packet19-E).',
    expiry: 'Remove with the orders Prisma write path at L3.',
  },
  'orders.reads': {
    owner: 'drizzle-migration',
    description:
      'Orders module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the orders Prisma read path at L3.',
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

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'orders.reads',
  });
}

/** OrdersService positional construction: prisma 0,
 * centralAuth 30, database 34, flags 35. */
function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
  centralAuth?: unknown,
): OrdersService {
  const args: unknown[] = new Array(36).fill(undefined);
  args[0] = prisma;
  args[30] = centralAuth;
  args[34] = database;
  args[35] = flags;
  return new (OrdersService as never)(...args);
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

/** findAll queue: list, count, stats, items, payments, shipments, dispatches. */
function listResponses() {
  return [
    [rawListRow()],
    [{ total: '41' }],
    [{ statusId: 'status-1', total: '41' }],
    [{ ...rawItemRow }],
    [{ ...rawPaymentRow }],
    [],
    [],
  ];
}

describe('Row mapping (exact shape, Decimal exact, no widening)', () => {
  it('mapOrderRow: 82 scalar keys in model order, Decimal JSON, nulls', () => {
    const mapped = mapOrderRow(rawOrderRow());
    expect(Object.keys(mapped)).toHaveLength(82);
    expect(Object.keys(mapped).slice(0, 4)).toEqual([
      'tenantId',
      'id',
      'displayId',
      'kind',
    ]);
    expect(Object.keys(mapped).slice(-3)).toEqual([
      'externalOrderId',
      'ingestFlags',
      'storeMetadata',
    ]);
    // Prisma serialises Decimal("1560.50") as "1560.5" in JSON.
    expect(mapped.total).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify(mapped.total)).toBe('"1560.5"');
    expect(JSON.stringify(mapped.subtotal)).toBe('"1500.5"');
    expect(mapped.partialAmount).toBeNull();
    expect(mapped.shippingCost).toBeNull();
    expect(mapped.ingestFlags).toEqual([]);
    expect(mapped.createdAt).toEqual(CREATED);
    expect(mapped).not.toHaveProperty('customer');
    expect(mapped).not.toHaveProperty('status__id');
  });

  it('toPrismaDecimal refuses non-string money (float guard)', () => {
    expect(() => toPrismaDecimal(10.5)).toThrow(/non-string/);
    expect(toPrismaDecimal('10.50').toString()).toBe('10.5');
  });

  it('escapeLikePattern escapes %, _ and backslash literally', () => {
    expect(escapeLikePattern('100%_\\')).toBe('100\\%\\_\\\\');
    expect(escapeLikePattern('plain')).toBe('plain');
  });
});

describe('Flag selection (fail-to-Prisma matrix)', () => {
  it('flag off: findAll serves Prisma, database never touched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(listResponses());
    const svc = makeService(prisma, database, makeFlags({}));
    const result = await inTenant(() => svc.findAll({ page: 1, perPage: 10 }));
    expect(prisma.order.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
    expect(result.meta).toEqual({
      total: 7,
      page: 1,
      perPage: 10,
      totalPages: 1,
      statusCounts: { 'status-1': 7 },
    });
  });

  it('master off: closure listed but Prisma serves', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(listResponses());
    const svc = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURES: 'orders.reads' }),
    );
    await inTenant(() => svc.findAll({}));
    expect(prisma.order.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort mismatch: Prisma serves; cohort match: Drizzle serves', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(listResponses());
    const cohortFlags = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'orders.reads',
      DRIZZLE_CLOSURE_ORDERS_READS_TENANTS: OTHER_TENANT_ID,
    });
    const svc = makeService(prisma, database, cohortFlags);
    await inTenant(() => svc.findAll({}));
    expect(prisma.order.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();

    const prisma2 = makePrisma();
    const db2 = makeDatabase(listResponses());
    const svc2 = makeService(prisma2, db2.database, enabledFlags());
    await inTenant(() => svc2.findAll({}));
    expect(prisma2.order.findMany).not.toHaveBeenCalled();
    expect(db2.withTenant).toHaveBeenCalled();
    expect(db2.withTenant.mock.calls[0][0]).toBe(TENANT_ID);
    expect(db2.withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-only',
      operationClass: 'read',
    });
  });

  it('enabled but DatabaseService unwired: throws, never silent Prisma', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma, undefined, enabledFlags());
    await expect(inTenant(() => svc.findAll({}))).rejects.toThrow(
      /not wired into OrdersModule/,
    );
    expect(prisma.order.findMany).not.toHaveBeenCalled();
  });

  it('write exclusion: rotateViewToken stays Prisma with reads-only flag-on (packet19-E writes off)', async () => {
    const prisma = makePrisma();
    prisma.order.findFirst.mockResolvedValue({
      id: 'order-1',
      trashedAt: null,
    });
    const { database, withTenant } = makeDatabase(listResponses());
    const svc = makeService(prisma, database, enabledFlags());
    await inTenant(() => svc.rotateViewToken('order-1'));
    expect(prisma.order.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.order.update).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('findOne detail flips flag-on (packet14): missing -> 404, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[]]);
    const svc = makeService(prisma, database, enabledFlags());
    await expect(
      inTenant(() => svc.findOne('order-1', { role: 'admin' })),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.order.findUnique).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalled();
  });
});

describe('findAll Drizzle path', () => {
  it('list shape/meta/statusCounts, tenant predicate, escaped search', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase(listResponses());
    const svc = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() =>
      svc.findAll({ page: 2, perPage: 10, search: '100%_\\' }),
    );
    expect(result.meta).toEqual({
      total: 41,
      page: 2,
      perPage: 10,
      totalPages: 5,
      statusCounts: { 'status-1': 41 },
    });
    const row = result.data[0] as Record<string, any>;
    expect(JSON.stringify(row.total)).toBe('"1560.5"');
    // transformOrder rebuilds customer from the order
    // snapshot on both paths (D-A), replacing the include.
    expect(row.customer).toEqual({
      id: 'cust-1',
      name: 'Guest One',
      firstName: 'Guest',
      lastName: 'One',
      email: '',
      phone: '+8801712121213',
      phoneNumber: '+8801712121213',
    });
    expect(row.status.name).toBe('Pending');
    expect(row.showroom).toBeNull();
    expect(row.exchangeOfOrder).toBeNull();
    expect(row.editLock).toBeNull();
    expect(row.shipment).toBeNull();
    expect(row.items[0].product).toEqual({
      id: 'prod-1',
      name: 'Panjabi',
      images: ['a.jpg'],
    });
    expect(JSON.stringify(row.items[0].price)).toBe('"750.25"');
    expect(JSON.stringify(row.payments[0].amount)).toBe('"500"');
    // transformOrder badge flags from _count.
    expect(row.activeReturnCount).toBe(2);
    expect(row.hasActiveExchange).toBe(true);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('o.tenant_id = $1');
    expect(sql).toContain('ILIKE');
    expect(params[0]).toBe(TENANT_ID);
    expect(params).toContain('%100\\%\\_\\\\%');
    // No raw interpolation of the search term.
    expect(sql).not.toContain('100%');
  });

  it('unknown sort field falls back to createdAt instead of reaching SQL', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase(listResponses());
    const svc = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() =>
      svc.findAll({ sort: 'id; DROP TABLE "Order"' }),
    );
    expect(result.meta.total).toBe(41);
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain('ORDER BY o."createdAt" DESC');
    expect(sql).not.toContain('DROP TABLE');
  });
});

describe('Customer + bulk + remaining Drizzle paths', () => {
  it('findMyOrders shape/meta; findMyOrderById 404 on missing', async () => {
    const prisma = makePrisma();
    const myRow = { ...rawOrderRow(), ...rawStatusJoin };
    const { database } = makeDatabase([
      [myRow],
      [{ total: '1' }],
      [{ ...rawItemRow }],
      [{ ...rawPaymentRow }],
      [],
      // findMyOrderById: no row
      [],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() =>
      svc.findMyOrders('cust-1', { page: 1, perPage: 10 }),
    );
    expect(result.meta.total).toBe(1);
    expect((result.data[0] as any).items[0].product.slug).toBe('panjabi');
    await expect(
      inTenant(() => svc.findMyOrderById('cust-1', 'missing')),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.order.findMany).not.toHaveBeenCalled();
  });

  it('bulkOrders + getRemainingFulfillment derivations unchanged', async () => {
    const prisma = makePrisma();
    const bulkRow = {
      ...rawOrderRow(),
      cust__id: 'cust-1',
      cust__name: 'Customer One',
      cust__email: null,
      cust__phone: '+8801712121213',
      ...rawStatusJoin,
    };
    const dispatchRow = {
      tenantId: TENANT_ID,
      id: 'disp-1',
      orderId: 'order-1',
      courier: 'steadfast',
      courierInvoiceRef: null,
      consignmentId: 'CN-1',
      trackingCode: 'TC-1',
      trackingUrl: null,
      status: 'PENDING',
      courierStatus: null,
      courierStatusAt: null,
      courierAmount: '1560.50',
      courierCancelRef: null,
      courierCancelAt: null,
      courierCancelResponse: null,
      courierCancelMode: null,
      panelCancelConfirmedAt: null,
      panelCancelConfirmedBy: null,
      credentialSetId: null,
      courierStoreShopId: null,
      lastSyncedAt: null,
      handedOverAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      productMapping: [{ productVariantId: 'prod-1', quantity: 1 }],
      notes: null,
      flaggedAt: null,
      createdAt: CREATED,
      updatedAt: UPDATED,
    };
    const { database } = makeDatabase([
      [bulkRow],
      [{ ...rawItemRow }],
      [{ ...rawPaymentRow }],
      [dispatchRow],
      // remaining: order, items, dispatches
      [rawOrderRow()],
      [{ ...rawItemRow }],
      [dispatchRow],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const bulk = await inTenant(() => svc.bulkOrders(['order-1']));
    expect(bulk).toHaveLength(1);
    expect((bulk[0] as any).items[0].variant).toBeNull();
    expect(JSON.stringify((bulk[0] as any).dispatches[0].courierAmount)).toBe(
      '"1560.5"',
    );
    const remaining = await inTenant(() =>
      svc.getRemainingFulfillment('order-1'),
    );
    expect(remaining).toEqual([
      {
        orderItemId: 'item-1',
        productId: 'prod-1',
        variantId: null,
        ordered: 2,
        dispatched: 1,
        remaining: 1,
      },
    ]);
  });
});

describe('Public lookups Drizzle path (DTO redaction intact)', () => {
  const publicRow = {
    id: 'order-1',
    displayId: 'ORD-261201-0001',
    createdAt: CREATED,
    total: '1560.50',
    timeline: [
      {
        status: 'Pending',
        timestamp: CREATED.toISOString(),
        performedBy: 'staff@example.com',
      },
      {
        status: 'Note',
        timestamp: CREATED.toISOString(),
        note: 'secret',
        visibility: 'private',
      },
    ],
    shippingAddress: { address: 'House 1', city: 'Dhaka', district: 'Dhaka' },
    courierService: 'steadfast',
    courierTrackingCode: 'TC-1',
    courierConsignmentId: 'CN-1',
    status__name: 'Pending',
    status__color: '#6B7280',
    cust__name: 'Customer One',
  };
  const publicItem = {
    id: 'item-1',
    orderId: 'order-1',
    quantity: 2,
    price: '750.25',
    isManual: false,
    manualName: null,
    comboId: null,
    productId: 'prod-1',
    prod__name: 'Panjabi',
    prod__slug: 'panjabi',
    prod__images: ['a.jpg'],
    cat__name: 'Clothing',
    combo__id: null,
    combo__name: null,
  };

  it('findByPhone / findByDisplayId / findByViewToken', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [publicRow],
      [publicItem],
      [{ orderId: 'order-1', trackingUrl: null }],
      [publicRow],
      [publicItem],
      [],
      [publicRow],
      [publicItem],
      [],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const byPhone = await inTenant(() => svc.findByPhone('01712121213'));
    expect(byPhone).toHaveLength(1);
    expect(byPhone[0].displayId).toBe('ORD-261201-0001');
    expect(JSON.stringify(byPhone[0].total)).toBe('"1560.5"');
    // Private timeline entry + performedBy never leave.
    expect(byPhone[0].timeline).toEqual([
      { status: 'Pending', timestamp: CREATED.toISOString() },
    ]);
    expect(byPhone[0]).not.toHaveProperty('guestPhone');

    const byDisplay = await inTenant(() =>
      svc.findByDisplayId('#ord-261201-0001'),
    );
    expect(byDisplay.status).toEqual({ name: 'Pending', color: '#6B7280' });

    const byToken = await inTenant(() => svc.findByViewToken('token-1'));
    expect(byToken.customer).toEqual({ name: 'Customer One' });

    const sqls = query.mock.calls.map((c) => c[0] as string);
    expect(sqls[0]).toContain('o.tenant_id = $1');
    // Token bound as parameter, never interpolated.
    expect(sqls.join(' ')).not.toContain('token-1');
    expect(prisma.order.findMany).not.toHaveBeenCalled();
    expect(prisma.order.findFirst).not.toHaveBeenCalled();
  });
});

describe('getStaff Drizzle path', () => {
  it('profiles from SQL, roles from central membership', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([
      [
        {
          id: 'user-1',
          firstName: 'Staff',
          lastName: 'One',
          betterAuthUserId: 'ba-1',
        },
        {
          id: 'user-2',
          firstName: 'Customer',
          lastName: 'Two',
          betterAuthUserId: 'ba-2',
        },
      ],
    ]);
    const centralAuth = {
      resolveTenantIdForOrg: jest.fn().mockReturnValue('org-1'),
      listOrganizationMembersInternal: jest
        .fn()
        .mockResolvedValue([{ userId: 'ba-1', role: 'admin' }]),
    };
    const svc = makeService(prisma, database, enabledFlags(), centralAuth);
    const staff = await inTenant(() => svc.getStaff());
    expect(staff).toEqual([
      { id: 'user-1', firstName: 'Staff', lastName: 'One', role: 'admin' },
    ]);
    expect(prisma.userProfile.findMany).not.toHaveBeenCalled();
  });
});

describe('Staff performance Drizzle path', () => {
  const employeeRow = {
    tenantId: TENANT_ID,
    id: 'emp-1',
    betterAuthUserId: 'ba-1',
    employeeId: 'EMP-1',
    departmentId: 'dep-1',
    designationId: null,
    accessPresetId: null,
    reportingToId: null,
    employmentType: 'FULL_TIME',
    status: 'active',
    joiningDate: CREATED,
    exitDate: null,
    salary: '50000.00',
    bankAccountNo: null,
    bankName: null,
    profilePictureUrl: null,
    notes: null,
    dateOfBirth: null,
    gender: null,
    nationality: null,
    nidNumber: null,
    presentAddress: null,
    permanentAddress: null,
    emergencyContactName: null,
    emergencyContactPhone: null,
    emergencyContactRelation: null,
    confirmationDate: null,
    exitReason: null,
    attendanceMethod: 'MANUAL',
    createdAt: CREATED,
    updatedAt: UPDATED,
    dep__id: 'dep-1',
    dep__name: 'Operations',
    des__id: null,
    des__name: null,
  };

  it('getStaffPerformance aggregation over SQL rows', async () => {
    const prisma = {
      employee: { findMany: jest.fn(), count: jest.fn() },
      userProfile: { findMany: jest.fn() },
      orderStaffEvent: { findMany: jest.fn() },
      order: { findMany: jest.fn() },
    };
    const { database } = makeDatabase([
      [employeeRow],
      [{ total: '1' }],
      [
        {
          id: 'user-1',
          betterAuthUserId: 'ba-1',
          firstName: 'Staff',
          lastName: 'One',
          email: 'staff@example.com',
        },
      ],
      [
        {
          orderId: 'order-1',
          employeeId: 'emp-1',
          userId: 'user-1',
          action: 'confirmed',
          toStatus: 'Confirmed',
          createdAt: CREATED,
        },
      ],
      [],
      [
        {
          id: 'order-1',
          total: '1560.50',
          timeline: [
            { status: 'Confirmed', timestamp: CREATED.toISOString() },
            { status: 'Delivered', timestamp: UPDATED.toISOString() },
          ],
          status__name: 'Delivered',
        },
      ],
    ]);
    const svc = new OrderStaffPerformanceService(
      prisma as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => svc.getStaffPerformance({}));
    expect(result.data).toHaveLength(1);
    expect(result.data[0].name).toBe('Staff One');
    expect(result.data[0].department).toBe('Operations');
    expect(result.data[0].ordersHandled).toBe(1);
    expect(result.data[0].delivered).toBe(1);
    expect(result.data[0].totalRevenue).toBe(1561);
    expect(result.meta.total).toBe(1);
    expect(prisma.employee.findMany).not.toHaveBeenCalled();
  });

  it('getStaffOrderDrilldown over SQL rows', async () => {
    const prisma = {
      employee: { findFirst: jest.fn() },
      userProfile: { findFirst: jest.fn() },
      orderStaffEvent: { findMany: jest.fn() },
      order: { findMany: jest.fn() },
    };
    const { database } = makeDatabase([
      [{ betterAuthUserId: 'ba-1' }],
      [{ id: 'user-1' }],
      [{ orderId: 'order-1' }],
      [{ id: 'order-1', assignedToId: 'user-1', createdAt: CREATED }],
      [
        {
          id: 'order-1',
          displayId: 'ORD-261201-0001',
          total: '1560.50',
          createdAt: CREATED,
          guestName: 'Guest One',
          guestPhone: '+8801712121213',
          timeline: [{ status: 'Delivered', timestamp: UPDATED.toISOString() }],
          status__id: 'status-1',
          status__name: 'Delivered',
          status__color: '#00AA00',
          cust__name: null,
          cust__phone: null,
        },
      ],
      [
        {
          orderId: 'order-1',
          action: 'delivered',
          fromStatus: 'Shipping',
          toStatus: 'Delivered',
          createdAt: UPDATED,
        },
      ],
    ]);
    const svc = new OrderStaffPerformanceService(
      prisma as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      svc.getStaffOrderDrilldown({ employeeId: 'emp-1', stage: 'delivered' }),
    );
    expect(result.meta.total).toBe(1);
    expect(result.data[0].customerName).toBe('Guest One');
    expect(result.data[0].total).toBe(1560.5);
    expect(result.data[0].events).toEqual([
      {
        action: 'delivered',
        fromStatus: 'Shipping',
        toStatus: 'Delivered',
        createdAt: UPDATED,
      },
    ]);
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });
});
