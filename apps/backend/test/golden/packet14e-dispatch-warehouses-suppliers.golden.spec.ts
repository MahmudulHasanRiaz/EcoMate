import { Client, Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { DispatchDrizzleRepository } from '../../src/dispatch/dispatch-drizzle.repository';
import { WarehousesDrizzleRepository } from '../../src/warehouses/warehouses-drizzle.repository';
import { SuppliersDrizzleRepository } from '../../src/suppliers/suppliers-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet14-E (DEC-22): dispatch
 * reads (new closure), warehouses expansion, suppliers
 * getPayments/getPayment on embedded PG. New path = repositories
 * on withTenant (tenant_id=$1 + FORCE RLS). Old-shape = hand-built
 * Prisma-shape expectation (Decimal/Date exact) + RLS-only raw
 * queries. Tenant B holds trap rows (same consignment/name/slug).
 * FKs omitted so cross-tenant references can exist.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = (d: string) => `${d} 10:00:00`;
const D = (d: string) => new Date(`${d}T10:00:00.000Z`);
const T = 'TEXT';
const TS = 'TIMESTAMP(3)';

const TABLES: Record<string, [string, string][]> = {
  Order: [
    ['displayId', T], ['customerId', T], ['total', 'DECIMAL(10,2)'],
    ['guestName', T], ['guestPhone', T], ['courierStatus', T],
  ],
  CustomerProfile: [['name', T], ['phone', T]],
  Dispatch: [
    ['orderId', T], ['courier', '"CourierService"'],
    ['courierInvoiceRef', T], ['consignmentId', T], ['trackingCode', T],
    ['trackingUrl', T], ['status', '"DispatchStatus"'],
    ['courierStatus', T], ['courierStatusAt', TS],
    ['courierAmount', 'DECIMAL(10,2)'], ['courierCancelRef', T],
    ['courierCancelAt', TS], ['courierCancelResponse', 'JSONB'],
    ['courierCancelMode', '"CourierCancelMode"'],
    ['panelCancelConfirmedAt', TS], ['panelCancelConfirmedBy', T],
    ['credentialSetId', T], ['courierStoreShopId', T],
    ['lastSyncedAt', TS], ['handedOverAt', TS], ['pickedUpAt', TS],
    ['deliveredAt', TS], ['productMapping', 'JSONB'], ['notes', T],
    ['flaggedAt', TS], ['createdAt', TS], ['updatedAt', TS],
  ],
  Warehouse: [
    ['name', T], ['slug', T], ['type', T], ['address', T], ['city', T],
    ['country', T], ['phone', T], ['email', T], ['logoUrl', T],
    ['hours', T], ['isActive', 'BOOLEAN'], ['createdAt', TS],
    ['updatedAt', TS],
  ],
  Zone: [
    ['warehouseId', T], ['name', T], ['isActive', 'BOOLEAN'],
    ['createdAt', TS], ['updatedAt', TS],
  ],
  Rack: [
    ['zoneId', T], ['name', T], ['isActive', 'BOOLEAN'],
    ['createdAt', TS], ['updatedAt', TS],
  ],
  Shelf: [
    ['rackId', T], ['name', T], ['isActive', 'BOOLEAN'],
    ['createdAt', TS], ['updatedAt', TS],
  ],
  BinLocation: [
    ['warehouseId', T], ['code', T], ['zoneId', T], ['rackId', T],
    ['shelfId', T], ['isActive', 'BOOLEAN'], ['createdAt', TS],
  ],
  Supplier: [
    ['name', T], ['slug', T], ['contactPerson', T], ['email', T],
    ['phone', T], ['address', T], ['city', T], ['country', T],
    ['taxId', T], ['paymentTerms', T], ['notes', T],
    ['isActive', 'BOOLEAN'], ['createdAt', TS], ['updatedAt', TS],
    ['totalPurchases', 'DECIMAL(14,2)'], ['totalPaid', 'DECIMAL(14,2)'],
    ['balance', 'DECIMAL(14,2)'],
  ],
  SupplierPayment: [
    ['supplierId', T], ['amount', 'DECIMAL(14,2)'], ['paidAt', TS],
    ['paymentMethod', T], ['accountId', T], ['reference', T],
    ['notes', T], ['journalEntryId', T], ['reversalJournalEntryId', T],
    ['createdAt', TS],
  ],
  SupplierPaymentInvoice: [['paymentId', T], ['invoiceNo', T]],
};

function schemaSql(): string {
  const tables = Object.entries(TABLES)
    .map(([name, cols]) => {
      const defs = cols.map(([c, ty]) => `"${c}" ${ty}`).join(', ');
      return (
        `CREATE TABLE "${name}" ("tenant_id" UUID NOT NULL DEFAULT ` +
        `(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, ` +
        `"id" TEXT NOT NULL, ${defs}, CONSTRAINT "${name}_pkey" PRIMARY KEY ("id"));`
      );
    })
    .join('\n');
  const names = Object.keys(TABLES).map((n) => `'${n}'`).join(',');
  return `
CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_RIDER','PICKUP_FAILED','ASSIGNED_TO_HUB','HOLD','DELIVERED','PARTIAL','RETURN_PENDING','RETURNED','CANCELLED');
CREATE TYPE "CourierCancelMode" AS ENUM ('API','MANUAL');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
${tables}
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${names}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;
}

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;
let dispatch: DispatchDrizzleRepository;
let warehouses: WarehousesDrizzleRepository;
let suppliers: SuppliersDrizzleRepository;

function serviceConfig(connectionString: string): DatabaseConfig {
  return {
    enabled: true, connectionString, poolMax: 4,
    idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet14e',
  };
}

async function seed(
  tenantId: string, table: string, rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) =>
          c === 'productMapping' || c === 'courierCancelResponse'
            ? JSON.stringify(row[c]) : row[c]),
      );
    }
  });
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v));

const dispatchRow = (id: string, over: Record<string, unknown> = {}) => ({
  id, orderId: 'ord-a', courier: 'steadfast', courierInvoiceRef: 'INV-1',
  consignmentId: 'CONS-1', trackingCode: 'TRK-1', trackingUrl: null,
  status: 'PICKED_UP', courierStatus: 'in-transit',
  courierStatusAt: W('2026-12-02'), courierAmount: '1250.50',
  courierCancelRef: null, courierCancelAt: null,
  courierCancelResponse: null, courierCancelMode: null,
  panelCancelConfirmedAt: null, panelCancelConfirmedBy: null,
  credentialSetId: 'set-a', courierStoreShopId: null, lastSyncedAt: null,
  handedOverAt: null, pickedUpAt: W('2026-12-02'), deliveredAt: null,
  productMapping: [], notes: null, flaggedAt: null,
  createdAt: W('2026-12-01'), updatedAt: W('2026-12-02'), ...over,
});

const expectedDispatch = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_A, id: 'disp-a1', orderId: 'ord-a',
  courier: 'steadfast', courierInvoiceRef: 'INV-1',
  consignmentId: 'CONS-1', trackingCode: 'TRK-1', trackingUrl: null,
  status: 'PICKED_UP', courierStatus: 'in-transit',
  courierStatusAt: D('2026-12-02'),
  courierAmount: new Prisma.Decimal('1250.50'),
  courierCancelRef: null, courierCancelAt: null,
  courierCancelResponse: null, courierCancelMode: null,
  panelCancelConfirmedAt: null, panelCancelConfirmedBy: null,
  credentialSetId: 'set-a', courierStoreShopId: null, lastSyncedAt: null,
  handedOverAt: null, pickedUpAt: D('2026-12-02'), deliveredAt: null,
  productMapping: [], notes: null, flaggedAt: null,
  createdAt: D('2026-12-01'), updatedAt: D('2026-12-02'), ...over,
});

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet14e] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(schemaSql());
  } finally {
    await owner.end().catch(() => undefined);
  }
  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  dispatch = new DispatchDrizzleRepository(db);
  warehouses = new WarehousesDrizzleRepository(db);
  suppliers = new SuppliersDrizzleRepository(db);

  await seed(TENANT_A, 'CustomerProfile', [
    { id: 'cust-a', name: 'Karim', phone: '01711111111' },
  ]);
  await seed(TENANT_B, 'CustomerProfile', [
    { id: 'cust-b', name: 'Karim B', phone: '01711111111' },
  ]);
  await seed(TENANT_A, 'Order', [{
    id: 'ord-a', displayId: 'ORD-A1', customerId: 'cust-a',
    total: '1500.00', guestName: 'Guest A', guestPhone: '01822222222',
    courierStatus: null,
  }]);
  await seed(TENANT_B, 'Order', [{
    id: 'ord-b', displayId: 'ORD-A1', customerId: 'cust-b',
    total: '9999.00', guestName: 'Guest B', guestPhone: '01822222222',
    courierStatus: null,
  }]);
  await seed(TENANT_A, 'Dispatch', [
    dispatchRow('disp-a1'),
    dispatchRow('disp-a2', {
      orderId: null, courier: 'pathao', consignmentId: 'CONS-2',
      trackingCode: null, status: 'DISPATCHED', courierAmount: null,
      flaggedAt: W('2026-12-03'), createdAt: W('2026-12-03'),
    }),
  ]);
  // Tenant B trap: same consignment, cross-tenant orderId pointer.
  await seed(TENANT_B, 'Dispatch', [
    dispatchRow('disp-b1', { orderId: 'ord-a', credentialSetId: 'set-b' }),
  ]);

  for (const [tenant, sfx] of [[TENANT_A, 'a'], [TENANT_B, 'b']] as const) {
    await seed(tenant, 'Warehouse', [{
      id: `wh-${sfx}`, name: `Main ${sfx}`, slug: 'main', type: 'main',
      address: null, city: 'Dhaka', country: 'Bangladesh', phone: null,
      email: null, logoUrl: null, hours: null, isActive: true,
      createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
    }]);
    await seed(tenant, 'Zone', [{
      id: `zone-${sfx}`, warehouseId: `wh-${sfx}`, name: 'Zone A',
      isActive: true, createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
    }]);
    await seed(tenant, 'Rack', [{
      id: `rack-${sfx}`, zoneId: `zone-${sfx}`, name: 'Rack 1',
      isActive: true, createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
    }]);
    await seed(tenant, 'Shelf', [{
      id: `shelf-${sfx}`, rackId: `rack-${sfx}`, name: 'Shelf 1',
      isActive: true, createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
    }]);
    await seed(tenant, 'BinLocation', [{
      id: `bin-${sfx}`, warehouseId: `wh-${sfx}`, code: 'BIN-1',
      zoneId: `zone-${sfx}`, rackId: `rack-${sfx}`,
      shelfId: `shelf-${sfx}`, isActive: true, createdAt: W('2026-12-01'),
    }]);
    await seed(tenant, 'Supplier', [{
      id: `sup-${sfx}`, name: `Supplier ${sfx}`, slug: 'supplier',
      contactPerson: null, email: null, phone: null, address: null,
      city: null, country: 'Bangladesh', taxId: null, paymentTerms: null,
      notes: null, isActive: true, createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'), totalPurchases: '1000.00',
      totalPaid: '500.50', balance: '499.50',
    }]);
    await seed(tenant, 'SupplierPayment', [{
      id: `pay-${sfx}`, supplierId: `sup-${sfx}`, amount: '500.50',
      paidAt: W('2026-12-02'), paymentMethod: 'bank', accountId: null,
      reference: null, notes: null, journalEntryId: null,
      reversalJournalEntryId: null, createdAt: W('2026-12-02'),
    }]);
    await seed(tenant, 'SupplierPaymentInvoice', [{
      id: `inv-${sfx}`, paymentId: `pay-${sfx}`, invoiceNo: 'PINV-1',
    }]);
  }
}, 120_000);

afterAll(async () => {
  await oldPool?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('packet14e golden', () => {
  it('dispatch findAll search+facets zero-diff, B trap invisible', async () => {
    const result = await dispatch.findAll(TENANT_A, { search: 'CONS-1' }, 1, 10);
    assertZeroDiff('dispatch findAll', json({
      rows: [{
        ...expectedDispatch(),
        order: {
          id: 'ord-a', displayId: 'ORD-A1',
          total: new Prisma.Decimal('1500.00'), guestName: 'Guest A',
          guestPhone: '01822222222', courierStatus: null,
        },
      }],
      total: 1,
      facets: { status: { PICKED_UP: 1 }, courier: { steadfast: 1 } },
    }), json(result));
    // Customer-phone search branch + unmatched filter.
    const byPhone = await dispatch.findAll(TENANT_A, { search: '01711111111' }, 1, 10);
    expect(byPhone.rows.map((r) => r.id)).toEqual(['disp-a1']);
    const unmatched = await dispatch.findAll(TENANT_A, { unmatched: 'true' }, 1, 10);
    expect(unmatched.rows.map((r) => r.id)).toEqual(['disp-a2']);
    expect(unmatched.rows[0].order).toBeNull();
  });

  it('dispatch findOne/findFlagged/getMetrics zero-diff + isolation', async () => {
    const one = await dispatch.findOne(TENANT_A, 'disp-a1');
    assertZeroDiff('dispatch findOne', json({
      ...expectedDispatch(),
      order: {
        id: 'ord-a', displayId: 'ORD-A1',
        total: new Prisma.Decimal('1500.00'), guestName: 'Guest A',
        guestPhone: '01822222222', courierStatus: null,
      },
    }), json(one));
    expect(await dispatch.findOne(TENANT_A, 'disp-b1')).toBeNull();
    const flagged = await dispatch.findFlagged(TENANT_A);
    expect(flagged.map((r) => r.id)).toEqual(['disp-a2']);
    expect(flagged[0].order).toBeNull();
    const metrics = await dispatch.getMetrics(TENANT_A, {});
    expect(metrics.total).toBe(2);
    expect(metrics.byCourier).toEqual(expect.arrayContaining([
      { courier: 'steadfast', count: 1 }, { courier: 'pathao', count: 1 },
    ]));
    expect(metrics.byStatus).toEqual(expect.arrayContaining([
      { status: 'PICKED_UP', count: 1 }, { status: 'DISPATCHED', count: 1 },
    ]));
  });

  it('warehouses bins + hierarchy lists zero-diff + isolation', async () => {
    const bins = await warehouses.findAllBins(TENANT_A, { search: 'bin-1' });
    expect(bins).toHaveLength(1);
    expect(bins[0].warehouse).toEqual({ id: 'wh-a', name: 'Main a' });
    expect(bins[0].zone).toEqual({ id: 'zone-a', name: 'Zone A' });
    expect(bins[0].shelf).toEqual({ id: 'shelf-a', name: 'Shelf 1' });
    const listed = await warehouses.listBinLocations(TENANT_A, 'wh-a');
    expect(listed.map((b) => b.id)).toEqual(['bin-a']);
    expect(await warehouses.listBinLocations(TENANT_A, 'wh-b')).toEqual([]);
    const zones = await warehouses.listZones(TENANT_A, 'wh-a');
    assertZeroDiff('listZones', json([{
      tenantId: TENANT_A, id: 'zone-a', warehouseId: 'wh-a', name: 'Zone A',
      isActive: true, createdAt: D('2026-12-01'), updatedAt: D('2026-12-01'),
      racks: [{
        tenantId: TENANT_A, id: 'rack-a', zoneId: 'zone-a', name: 'Rack 1',
        isActive: true, createdAt: D('2026-12-01'), updatedAt: D('2026-12-01'),
        shelves: [{
          tenantId: TENANT_A, id: 'shelf-a', rackId: 'rack-a',
          name: 'Shelf 1', isActive: true, createdAt: D('2026-12-01'),
          updatedAt: D('2026-12-01'),
          bins: [{
            tenantId: TENANT_A, id: 'bin-a', warehouseId: 'wh-a',
            code: 'BIN-1', zoneId: 'zone-a', rackId: 'rack-a',
            shelfId: 'shelf-a', isActive: true, createdAt: D('2026-12-01'),
          }],
        }],
      }],
    }]), json(zones));
    const racks = await warehouses.listRacks(TENANT_A, 'zone-a');
    expect(racks[0].shelves[0].bins[0].code).toBe('BIN-1');
    const shelves = await warehouses.listShelves(TENANT_A, 'rack-a');
    expect(shelves[0].bins[0].code).toBe('BIN-1');
  });

  it('warehouse hierarchy guards + isolation', async () => {
    expect((await warehouses.zoneById(TENANT_A, 'zone-a'))?.name).toBe('Zone A');
    expect(await warehouses.zoneById(TENANT_A, 'zone-b')).toBeNull();
    expect((await warehouses.zoneByWarehouseName(TENANT_A, 'wh-a', 'Zone A'))?.id)
      .toBe('zone-a');
    expect((await warehouses.rackByZoneName(TENANT_A, 'zone-a', 'Rack 1'))?.id)
      .toBe('rack-a');
    expect((await warehouses.shelfByRackName(TENANT_A, 'rack-a', 'Shelf 1'))?.id)
      .toBe('shelf-a');
    const zoneGuard = await warehouses.zoneDeleteGuard(TENANT_A, 'zone-a');
    expect(zoneGuard?.racks).toEqual([{ id: 'rack-a' }]);
    expect(zoneGuard?.bins).toEqual([{ id: 'bin-a' }]);
    const rackGuard = await warehouses.rackDeleteGuard(TENANT_A, 'rack-a');
    expect(rackGuard?.shelves).toEqual([{ id: 'shelf-a' }]);
    const shelfGuard = await warehouses.shelfDeleteGuard(TENANT_A, 'shelf-a');
    expect(shelfGuard?.bins).toEqual([{ id: 'bin-a' }]);
    expect(await warehouses.shelfDeleteGuard(TENANT_A, 'shelf-b')).toBeNull();
  });

  it('suppliers getPayments/getPayment zero-diff + isolation', async () => {
    const payments = await suppliers.getPayments(TENANT_A, 'sup-a', 1, 20);
    assertZeroDiff('getPayments', json({
      data: [{
        tenantId: TENANT_A, id: 'pay-a', supplierId: 'sup-a',
        amount: new Prisma.Decimal('500.50'), paidAt: D('2026-12-02'),
        paymentMethod: 'bank', accountId: null, reference: null,
        notes: null, journalEntryId: null, reversalJournalEntryId: null,
        createdAt: D('2026-12-02'),
        invoices: [{
          tenantId: TENANT_A, id: 'inv-a', paymentId: 'pay-a',
          invoiceNo: 'PINV-1',
        }],
      }],
      meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
    }), json(payments));
    const one = await suppliers.getPayment(TENANT_A, 'pay-a');
    expect(one?.supplier).toEqual({
      id: 'sup-a', name: 'Supplier a', slug: 'supplier',
    });
    expect(await suppliers.getPayment(TENANT_A, 'pay-b')).toBeNull();
    expect(await suppliers.getPayments(TENANT_A, 'sup-b', 1, 20)).toBeNull();
  });

  it('RLS: no tenant GUC = 0 rows on raw pool', async () => {
    const client = await oldPool.connect();
    try {
      const res = await client.query('SELECT count(*)::int AS n FROM "Dispatch"');
      expect(res.rows[0].n).toBe(0);
    } finally {
      client.release();
    }
  });
});
