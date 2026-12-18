import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DispatchService } from '../dispatch.service';
import {
  buildDispatchWhere,
  escapeDispatchLike,
  mapDispatchRow,
} from '../dispatch-drizzle.repository';
import { WarehousesService } from '../../warehouses/warehouses.service';
import { SuppliersService } from '../../suppliers/suppliers.service';

/**
 * Packet14-E fake-equivalence spec: dispatch reads (new
 * 'dispatch.reads' closure, coordinator registers), warehouses
 * expansion, suppliers getPayments/getPayment. Fakes only — real
 * embedded-PG golden run separately (zero-diff + isolation);
 * staging shadow/soak still owed before any flag-on (DEC-27).
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const REGISTERED = {
  'dispatch.reads': {
    owner: 'drizzle-migration',
    description: 'Dispatch read closure served by Drizzle.',
    expiry: 'Remove with the dispatch Prisma read path at L3.',
  },
  'warehouses.reads': {
    owner: 'drizzle-migration',
    description: 'Warehouses read closure served by Drizzle.',
    expiry: 'Remove with the warehouses Prisma read path at L3.',
  },
  // packet18: write selection consulted on warehouse writes;
  // never enabled in this spec (reads ON keeps writes Prisma).
  'warehouses.writes': {
    owner: 'drizzle-migration',
    description: 'Warehouses write closure served by Drizzle.',
    expiry: 'Remove with the warehouses Prisma write path at L3.',
  },
  'suppliers.reads': {
    owner: 'drizzle-migration',
    description: 'Suppliers read closure served by Drizzle.',
    expiry: 'Remove with the suppliers Prisma read path at L3.',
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
const enabled = (closure: string) =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: closure });

function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(async (_sql: string, _params?: unknown[]) =>
    queue.length ? queue.shift()! : [],
  );
  const withTenant = jest.fn(
    async (
      _id: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _o?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const rawDispatch = {
  tenantId: TENANT_ID, id: 'd-1', orderId: 'o-1', courier: 'steadfast',
  courierInvoiceRef: 'INV-1', consignmentId: 'C-1', trackingCode: 'T-1',
  trackingUrl: null, status: 'PICKED_UP', courierStatus: 'in-transit',
  courierStatusAt: new Date('2026-12-01T10:00:00Z'),
  courierAmount: '1250.50', courierCancelRef: null, courierCancelAt: null,
  courierCancelResponse: null, courierCancelMode: null,
  panelCancelConfirmedAt: null, panelCancelConfirmedBy: null,
  credentialSetId: 'set-1', courierStoreShopId: null, lastSyncedAt: null,
  handedOverAt: null, pickedUpAt: null, deliveredAt: null,
  productMapping: [], notes: null, flaggedAt: null,
  createdAt: new Date('2026-12-01T09:00:00Z'),
  updatedAt: new Date('2026-12-01T09:00:00Z'),
  order__id: 'o-1', order__displayId: 'ORD-1', order__total: '1500.00',
  order__guestName: 'Guest', order__guestPhone: '01700000000',
  order__courierStatus: null,
};

function makeDispatchPrisma() {
  return {
    dispatch: {
      count: jest.fn().mockResolvedValue(1),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      groupBy: jest.fn().mockResolvedValue([]),
    },
  };
}
function makeDispatchService(prisma: unknown, database: unknown, flags: unknown) {
  return new DispatchService(
    prisma as never, {} as never, {} as never, {} as never, {} as never,
    undefined, undefined, undefined, undefined,
    database as never, flags as never,
  );
}

describe('packet14e dispatch reads', () => {
  it('mapDispatchRow: exact key order, Decimal + Date mapping', () => {
    const mapped = mapDispatchRow({ ...rawDispatch });
    expect(Object.keys(mapped)).toEqual([
      'tenantId', 'id', 'orderId', 'courier', 'courierInvoiceRef',
      'consignmentId', 'trackingCode', 'trackingUrl', 'status',
      'courierStatus', 'courierStatusAt', 'courierAmount',
      'courierCancelRef', 'courierCancelAt', 'courierCancelResponse',
      'courierCancelMode', 'panelCancelConfirmedAt',
      'panelCancelConfirmedBy', 'credentialSetId', 'courierStoreShopId',
      'lastSyncedAt', 'handedOverAt', 'pickedUpAt', 'deliveredAt',
      'productMapping', 'notes', 'flaggedAt', 'createdAt', 'updatedAt',
    ]);
    expect(mapped.courierAmount).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify(mapped.courierAmount)).toBe('"1250.5"');
    expect(mapped.createdAt).toBeInstanceOf(Date);
  });

  it('buildDispatchWhere mirrors buildWhere incl unmatched overwrite + facet drop', () => {
    const w = buildDispatchWhere(
      { orderId: 'o-1', unmatched: 'true', courier: 'pathao', status: 'HOLD' },
      false,
    );
    expect(w.sql).toContain('d."orderId" IS NULL');
    expect(w.sql).not.toContain('d."orderId" =');
    expect(w.params).toEqual(['pathao', 'HOLD']);
    const facet = buildDispatchWhere(
      { courier: 'pathao', status: 'HOLD', search: 'a%b_c' }, true);
    expect(facet.sql).not.toContain('CourierService');
    expect(facet.params).toEqual(['%a\\%b\\_c%']);
    expect(facet.needsCustomerJoin).toBe(true);
    expect(escapeDispatchLike('a\\b')).toBe('a\\\\b');
    expect(() => buildDispatchWhere({ startDate: 'junk' }, false)).toThrow();
  });

  it('flag off (registered packet14): Prisma path, database untouched', async () => {
    const prisma = makeDispatchPrisma();
    const { database, withTenant } = makeDatabase([]);
    // Registered packet14, default off: fail-to-Prisma.
    const shipped = new ClosureFlagsService({
      env: {
        DRIZZLE_DATABASE_ENABLED: 'true',
      } as NodeJS.ProcessEnv,
      nodeEnv: 'production',
      auditLog: () => {}, warnLog: () => {},
    });
    const svc = makeDispatchService(prisma, database, shipped);
    await inTenant(() => svc.findAll({}));
    expect(prisma.dispatch.count).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on: findAll/findOne/findFlagged/getMetrics via tenant SQL, Prisma untouched', async () => {
    const prisma = makeDispatchPrisma();
    const { database, withTenant, query } = makeDatabase([
      [{ total: '1' }], [rawDispatch],
      [{ status: 'PICKED_UP', n: '1' }], [{ courier: 'steadfast', n: '1' }],
      [rawDispatch],
      [{ ...rawDispatch, flaggedAt: new Date() }],
      [{ courier: 'steadfast', n: '1' }],
      [{ status: 'PICKED_UP', n: '1' }], [{ total: '1' }],
    ]);
    const svc = makeDispatchService(prisma, database, enabled('dispatch.reads'));
    const list = await inTenant(() => svc.findAll({ search: 'C-1' }));
    expect(list.total).toBe(1);
    expect(list.data[0].panelCancelPending).toBe(false);
    expect(list.data[0].order.total).toBeInstanceOf(Prisma.Decimal);
    expect(list.facets).toEqual({
      status: { PICKED_UP: 1 }, courier: { steadfast: 1 },
    });
    const one = await inTenant(() => svc.findOne('d-1'));
    expect(one.id).toBe('d-1');
    const flagged = await inTenant(() => svc.findFlagged());
    expect(flagged[0].order).toEqual({
      displayId: 'ORD-1', total: new Prisma.Decimal('1500.00'),
      guestName: 'Guest', guestPhone: '01700000000',
    });
    const metrics = await inTenant(() => svc.getMetrics({}));
    expect(metrics).toEqual({
      total: 1,
      byCourier: [{ courier: 'steadfast', count: 1 }],
      byStatus: [{ status: 'PICKED_UP', count: 1 }],
    });
    expect(prisma.dispatch.count).not.toHaveBeenCalled();
    expect(prisma.dispatch.findMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(
      TENANT_ID, expect.any(Function),
      { accessMode: 'read-only', operationClass: 'read' },
    );
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect(params?.[0]).toBe(TENANT_ID);
      expect(sql).not.toMatch(/apiKey|secretKey|password/i);
    }
  });

  it('flag on: findOne missing -> identical 404; cohort mismatch -> Prisma', async () => {
    const prisma = makeDispatchPrisma();
    const { database } = makeDatabase([[]]);
    const svc = makeDispatchService(prisma, database, enabled('dispatch.reads'));
    await expect(inTenant(() => svc.findOne('nope'))).rejects.toThrow(
      'Dispatch not found',
    );
    const cohort = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'dispatch.reads',
      DRIZZLE_CLOSURE_DISPATCH_READS_TENANTS: OTHER_TENANT_ID,
    });
    const svc2 = makeDispatchService(prisma, database, cohort);
    await inTenant(() => svc2.getMetrics({}));
    expect(prisma.dispatch.groupBy).toHaveBeenCalled();
  });
});

describe('packet14e warehouses + suppliers expansion', () => {
  it('warehouses: listZones assembles hierarchy, guard read flips, write stays Prisma', async () => {
    const zone = {
      tenantId: TENANT_ID, id: 'z-1', warehouseId: 'wh-1', name: 'A',
      isActive: true, createdAt: new Date(), updatedAt: new Date(),
    };
    const rack = {
      tenantId: TENANT_ID, id: 'r-1', zoneId: 'z-1', name: 'R1',
      isActive: true, createdAt: new Date(), updatedAt: new Date(),
    };
    const shelf = {
      tenantId: TENANT_ID, id: 's-1', rackId: 'r-1', name: 'S1',
      isActive: true, createdAt: new Date(), updatedAt: new Date(),
    };
    const bin = {
      tenantId: TENANT_ID, id: 'b-1', warehouseId: 'wh-1', code: 'B1',
      zoneId: 'z-1', rackId: 'r-1', shelfId: 's-1', isActive: true,
      createdAt: new Date(),
    };
    const prisma = {
      zone: {
        findMany: jest.fn(), findFirst: jest.fn(),
        create: jest.fn().mockResolvedValue({ id: 'z-new' }),
      },
    };
    const { database, query } = makeDatabase([
      [zone], [rack], [shelf], [bin], [],
    ]);
    const svc = new WarehousesService(
      prisma as never, database as never, enabled('warehouses.reads'));
    const zones = await inTenant(() => svc.listZones('wh-1'));
    expect(zones[0].racks[0].shelves[0].bins[0].code).toBe('B1');
    expect(prisma.zone.findMany).not.toHaveBeenCalled();
    await inTenant(() =>
      svc.createZone('wh-1', { name: 'B' } as never));
    expect(prisma.zone.findFirst).not.toHaveBeenCalled();
    expect(prisma.zone.create).toHaveBeenCalledTimes(1);
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect(params?.[0]).toBe(TENANT_ID);
    }
  });

  it('suppliers: getPayments/getPayment flip with Decimal passthrough + 404 parity', async () => {
    const payment = {
      tenantId: TENANT_ID, id: 'p-1', supplierId: 'sup-1',
      amount: '500.50', paidAt: new Date(), paymentMethod: 'bank',
      accountId: null, reference: null, notes: null,
      journalEntryId: null, reversalJournalEntryId: null,
      createdAt: new Date(),
    };
    const invoice = {
      tenantId: TENANT_ID, id: 'inv-1', paymentId: 'p-1',
      invoiceNo: 'PINV-1',
    };
    const prisma = {
      supplier: { findFirst: jest.fn() },
      supplierPayment: { findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() },
    };
    const { database, query } = makeDatabase([
      [{ id: 'sup-1' }], [payment], [{ total: '1' }], [invoice],
      [{ ...payment, supplier__id: 'sup-1', supplier__name: 'Sup', supplier__slug: 'sup' }],
      [invoice],
      [],
    ]);
    const svc = new SuppliersService(
      prisma as never, undefined, database as never, enabled('suppliers.reads'));
    const payments = await inTenant(() => svc.getPayments('sup-1', 1, 20));
    expect(payments.meta.total).toBe(1);
    expect(payments.data[0].amount).toBeInstanceOf(Prisma.Decimal);
    expect(payments.data[0].invoices[0].invoiceNo).toBe('PINV-1');
    const one = await inTenant(() => svc.getPayment('p-1'));
    expect(one.supplier).toEqual({ id: 'sup-1', name: 'Sup', slug: 'sup' });
    expect(Object.keys(one)).toEqual([
      'tenantId', 'id', 'supplierId', 'amount', 'paidAt', 'paymentMethod',
      'accountId', 'reference', 'notes', 'journalEntryId',
      'reversalJournalEntryId', 'createdAt', 'invoices', 'supplier',
    ]);
    await expect(inTenant(() => svc.getPayments('nope', 1, 20))).rejects.toThrow(
      'Supplier with ID nope not found',
    );
    expect(prisma.supplierPayment.findMany).not.toHaveBeenCalled();
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect(params?.[0]).toBe(TENANT_ID);
    }
  });
});
