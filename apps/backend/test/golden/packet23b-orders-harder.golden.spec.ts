import * as fs from 'node:fs';
import * as path from 'node:path';
import { createGoldenDelegateClient } from '../../src/testing/golden-delegate-client';
import { Decimal } from '../../src/database/shared-types';
import { Client, Pool } from 'pg';
import { ClosureFlagsService } from '../../src/database/flags';
import { OrdersService } from '../../src/orders/orders.service';
import { OrderStaffPerformanceService } from '../../src/orders/order-staff-performance.service';
import { runWithTenant } from '../../src/tenancy/tenant-context';
import { assertZeroDiff } from './canonical';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  W,
  type Packet10Db,
} from './packet10-harness';

/**
 * Golden equivalence + isolation, packet23 batch B (DEC-22):
 * granular 'orders.update' + 'orders.status-transition'
 * (flag OFF default). Service-level: tenant A = Prisma
 * (flags off), tenant B = Drizzle (both keys on, injected
 * registry), identical seeds/inputs, real
 * OrderStatusTransition trigger (production migration SQL)
 * installed on the packet19e schema. Zero-diff views +
 * final rows EXCEPT pinned divergences:
 *  - manual item price 1.005 x3: exact stored-price subtotal
 *    3.03 vs Prisma float 3.015 -> 3.02 (Boss exact-money
 *    #32; asserted, then normalized away for the diff).
 *  - DB-clock updatedAt/createdAt (stripped), generated ids
 *    (staff-event/transition/manual-item, stripped).
 * PINNED Prisma, not exercised on Drizzle: create() (stock
 * reserve + coupon/counter exactly-once + payment +
 * tracking), items/customer/payment updateOrder branches,
 * product add/remove item, Confirmed/Cancelled/Delivered/
 * Returned/Return Pending/Hold-from-Cancelled targets,
 * verifyPayment, bulkStatusChange, cancelByCustomer.
 *
 * Run: NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest test/golden/packet23b-orders-harder
 */
const TABLES = [
  'Order',
  'OrderItem',
  'OrderStaffEvent',
  'OrderStatus',
  'OrderStatusTransition',
  'Payment',
  'CustomerProfile',
  'Employee',
  'User',
];

let h: Packet10Db;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];

const REGISTRY = Object.fromEntries(
  [
    'orders.reads',
    'orders.writes',
    'orders.update',
    'orders.status-transition',
  ].map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'orders.update,orders.status-transition',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 'golden' }, fn);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeService(prisma: any, on: boolean) {
  const args: unknown[] = new Array(36).fill(undefined);
  args[0] = prisma;
  args[7] = { emit: () => undefined };
  args[18] = { getLock: async () => null };
  args[19] = {
    processOrderCommissions: async () => undefined,
    reverseForOrder: async () => undefined,
  };
  // Ctor is (database, flags) since the PrismaService param was
  // removed; passing the client as `database` silently swallowed
  // staff-event writes (recordStaffEvent catch). Wire h.db + flags.
  args[23] = new OrderStaffPerformanceService(h.db, makeFlags(on));
  args[24] = { recordTransition: async () => undefined };
  args[34] = h.db;
  args[35] = makeFlags(on);
  return new (OrdersService as never)(...args) as OrdersService;
}

const STRIP = new Set([
  'tenantId',
  'tenant_id',
  'createdAt',
  'updatedAt',
  'assignedAt',
  'occurredAt',
  'timestamp',
  'viewToken',
]);
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return value.toISOString();
  if (Decimal.isDecimal(value)) return String(value);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!STRIP.has(k)) out[k] = norm(v);
    }
    return out;
  }
  return value;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sortItems = (view: any) => ({
  ...view,
  items: [...(view.items ?? [])]
    .map((i: Record<string, unknown>) => {
      const { id: _id, ...rest } = i;
      return rest;
    })
    .sort((a, b) =>
      String(a.manualName ?? a.productId).localeCompare(
        String(b.manualName ?? b.productId),
      ),
    ),
});

const orderSeed = (
  id: string,
  statusId: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  displayId: `ORD-${id}`,
  kind: 'SALE',
  customerId: 'cust-1',
  statusId,
  subtotal: '3.35',
  shippingCharge: '100.00',
  discount: '0.00',
  discountType: 'flat',
  autoDiscount: '0.00',
  total: '103.35',
  shippingAddress: { city: 'Dhaka' },
  timeline: [{ type: 'created', timestamp: '2026-02-01T10:00:00.000Z' }],
  paymentStatus: 'UNPAID',
  paymentOptionType: 'CASH_ON_DELIVERY',
  source: 'MANUAL',
  salesChannel: 'WEBSITE',
  channel: 'WEBSITE',
  salesChannelType: 'ONLINE',
  acquisitionType: 'ORGANIC',
  stockRestored: false,
  shippingChargeOverridden: false,
  ingestFlags: [],
  viewToken: `tok-${id}`,
  createdAt: W('2026-02-01'),
  updatedAt: W('2026-02-01'),
  ...extra,
});

beforeAll(async () => {
  h = await bootPacket10('packet19e-schema.sql', 'packet23b');
  // Install the real transition-writer (table + production
  // migration SQL) on top of the packet19e schema.
  const owner = new Client({ connectionString: h.golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`
      CREATE TABLE "OrderStatusTransition" (
        "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
        "id" TEXT NOT NULL,
        "orderId" TEXT NOT NULL,
        "fromStatus" TEXT,
        "toStatus" TEXT NOT NULL,
        "actorUserId" TEXT,
        "actorEmployeeId" TEXT,
        "actorType" TEXT NOT NULL DEFAULT 'staff',
        "isFirstForStatus" BOOLEAN NOT NULL DEFAULT false,
        "idempotencyKey" TEXT,
        "note" TEXT,
        "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
        "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "OrderStatusTransition_pkey" PRIMARY KEY ("tenant_id", "id")
      );
      ALTER TABLE "OrderStatusTransition" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "OrderStatusTransition" FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON "OrderStatusTransition"
        USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
        WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
      CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "OrderStatusTransition"
        FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
      GRANT SELECT, INSERT, UPDATE, DELETE ON "OrderStatusTransition" TO ecomate_app;
    `);
    await owner.query(
      fs.readFileSync(
        path.join(
          __dirname,
          '../../prisma/migrations/20261209230000_order_status_transition_writer/migration.sql',
        ),
        'utf8',
      ),
    );
  } finally {
    await owner.end().catch(() => undefined);
  }

  const mkPrisma = (tenantId: string) => {
    const pool = new Pool({
      connectionString: h.golden.appUrl,
      options: `-c app.tenant_id=${tenantId}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    return createGoldenDelegateClient(h.db, tenantId);
  };
  prismaA = mkPrisma(TENANT_A);
  prismaB = mkPrisma(TENANT_B);

  for (const tenant of [TENANT_A, TENANT_B]) {
    await h.seed(tenant, 'OrderStatus', [
      {
        id: 'status-pending',
        name: 'Pending',
        color: '#aa0',
        nextStatuses: [],
        isInitial: true,
        isFinal: false,
        sortOrder: 1,
        createdAt: W('2026-01-01'),
      },
      {
        id: 'status-hold',
        name: 'Hold',
        color: '#a0a',
        nextStatuses: [],
        isInitial: false,
        isFinal: false,
        sortOrder: 2,
        createdAt: W('2026-01-01'),
      },
      {
        id: 'status-recall',
        name: 'Recall',
        color: '#0aa',
        nextStatuses: [],
        isInitial: false,
        isFinal: false,
        sortOrder: 3,
        createdAt: W('2026-01-01'),
      },
      {
        id: 'status-pp',
        name: 'Payment Pending',
        color: '#aa0',
        nextStatuses: [],
        isInitial: false,
        isFinal: false,
        sortOrder: 4,
        createdAt: W('2026-01-01'),
      },
      {
        id: 'status-pv',
        name: 'Payment Verifying',
        color: '#a0a',
        nextStatuses: [],
        isInitial: false,
        isFinal: false,
        sortOrder: 5,
        createdAt: W('2026-01-01'),
      },
    ]);
    await h.seed(tenant, 'CustomerProfile', [
      {
        id: 'cust-1',
        phone: '+8801711111111',
        email: 'rahim@x.test',
        name: 'রহিম',
        createdAt: W('2026-01-01'),
        updatedAt: W('2026-01-01'),
      },
    ]);
    await h.seed(tenant, 'User', [
      {
        id: 'user-1',
        firstName: 'Ayesha',
        lastName: 'Khan',
        email: 'ayesha@x.test',
        phoneNumber: '01700000000',
        betterAuthUserId: 'ba-1',
        createdAt: W('2026-01-01'),
        updatedAt: W('2026-01-01'),
      },
    ]);
    await h.seed(tenant, 'Employee', [
      {
        id: 'emp-1',
        betterAuthUserId: 'ba-1',
        createdAt: W('2026-01-01'),
        updatedAt: W('2026-01-01'),
      },
    ]);
    await h.seed(tenant, 'Product', [
      {
        id: 'prod-1',
        name: 'পাঞ্জাবি',
        slug: 'panjabi',
        type: 'simple',
        basePrice: '3.35',
        effectivePrice: '3.35',
        stock: 5,
        availabilityMode: 'MANAGED_STOCK',
        isFeatured: false,
        isActive: true,
        status: 'active',
        manageStock: true,
        syncManagedStock: false,
        reservedStock: 0,
        createdAt: W('2026-01-01'),
        updatedAt: W('2026-01-01'),
      },
    ]);
    const sfx = tenant === TENANT_B ? 'b' : 'a';
    await h.seed(tenant, 'Order', [
      orderSeed('order-1', 'status-pending', {
        viewToken: `tok-order-1-${sfx}`,
      }),
      orderSeed('order-2', 'status-pp', {
        paymentStatus: 'PAYMENT_PENDING',
        viewToken: `tok-order-2-${sfx}`,
      }),
      orderSeed('order-3', 'status-pending', {
        viewToken: `tok-order-3-${sfx}`,
      }),
    ]);
    await h.seed(tenant, 'OrderItem', [
      {
        id: 'item-1',
        orderId: 'order-1',
        productId: 'prod-1',
        variantId: null,
        comboId: null,
        quantity: 1,
        price: '3.35',
        isManual: false,
        managedStockReserved: true,
        managedStockDeducted: false,
        createdAt: W('2026-02-01'),
      },
      {
        id: 'item-m1',
        orderId: 'order-1',
        productId: null,
        variantId: null,
        comboId: null,
        quantity: 1,
        price: '50.00',
        isManual: true,
        manualName: 'Old wrap',
        costSnapshot: '50.00',
        costType: 'not_set',
        managedStockReserved: false,
        managedStockDeducted: false,
        createdAt: W('2026-02-01'),
      },
      {
        id: 'item-2',
        orderId: 'order-2',
        productId: 'prod-1',
        variantId: null,
        comboId: null,
        quantity: 1,
        price: '3.35',
        isManual: false,
        managedStockReserved: false,
        managedStockDeducted: false,
        createdAt: W('2026-02-01'),
      },
      {
        id: 'item-3',
        orderId: 'order-3',
        productId: 'prod-1',
        variantId: null,
        comboId: null,
        quantity: 1,
        price: '3.35',
        isManual: false,
        managedStockReserved: false,
        managedStockDeducted: false,
        createdAt: W('2026-02-01'),
      },
    ]);
    await h.seed(tenant, 'Payment', [
      {
        id: 'pay-1',
        orderId: 'order-1',
        gatewayCode: 'cash',
        amount: '103.35',
        status: 'UNPAID',
        recordedAt: W('2026-02-01'),
        createdAt: W('2026-02-01'),
      },
    ]);
  }
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  await prismaB?.$disconnect().catch(() => undefined);
  for (const pool of pools) await pool.end().catch(() => undefined);
  await h?.stop().catch(() => undefined);
});

describe('packet23B orders harder golden', () => {
  jest.setTimeout(60_000);

  it('RLS posture incl. transition table', async () => {
    await expectRlsPosture(h, TABLES, 'Order');
  });

  it('updateOrder slice + manual add/remove: zero-diff except pinned exact', async () => {
    const svcA = makeService(prismaA, false);
    const svcB = makeService(prismaB, true);
    const dto = {
      shippingCharge: 0,
      discount: 10,
      discountType: 'percentage',
      customerNotes: 'কল করে নিশ্চিত করুন',
    };
    const a1 = await inTenant(TENANT_A, () =>
      svcA.updateOrder('order-1', dto as never),
    );
    const b1 = await inTenant(TENANT_B, () =>
      svcB.updateOrder('order-1', dto as never),
    );
    assertZeroDiff(
      'updateOrder slice',
      norm(sortItems(a1)),
      norm(sortItems(b1)),
    );

    // Manual add: pinned exact divergence 3.03 (B) vs 3.02 (A)
    // on the manual line's contribution; assert both, then
    // remove the line again on both paths for the final diff.
    const manual = {
      isManual: true,
      manualName: 'Gift wrap',
      quantity: 3,
      price: 1.005,
    };
    const a2: any = await inTenant(TENANT_A, () =>
      svcA.addItem('order-1', manual as never, 'user-1', 'ayesha@x.test'),
    );
    const b2: any = await inTenant(TENANT_B, () =>
      svcB.addItem('order-1', manual as never, 'user-1', 'ayesha@x.test'),
    );
    const aSub = Number(a2.subtotal);
    const bSub = Number(b2.subtotal);
    // Stored lines: 3.35 + 50.00 manual-old + new manual line.
    expect(bSub - aSub).toBeCloseTo(0.01, 10);

    const aManualId = a2.items.find(
      (i: any) => i.manualName === 'Gift wrap',
    ).id;
    const bManualId = b2.items.find(
      (i: any) => i.manualName === 'Gift wrap',
    ).id;
    const a3 = await inTenant(TENANT_A, () =>
      svcA.removeItem('order-1', aManualId, 'user-1', 'ayesha@x.test'),
    );
    const b3 = await inTenant(TENANT_B, () =>
      svcB.removeItem('order-1', bManualId, 'user-1', 'ayesha@x.test'),
    );
    assertZeroDiff('manual remove', norm(sortItems(a3)), norm(sortItems(b3)));
    const aOld = await inTenant(TENANT_A, () =>
      svcA.removeItem('order-1', 'item-m1', 'user-1', 'ayesha@x.test'),
    );
    const bOld = await inTenant(TENANT_B, () =>
      svcB.removeItem('order-1', 'item-m1', 'user-1', 'ayesha@x.test'),
    );
    assertZeroDiff(
      'manual remove seeded',
      norm(sortItems(aOld)),
      norm(sortItems(bOld)),
    );
  });

  it('status transitions + proof: zero-diff incl. trigger + staff rows', async () => {
    const svcA = makeService(prismaA, false);
    const svcB = makeService(prismaB, true);
    const a1 = await inTenant(TENANT_A, () =>
      svcA.updateStatus(
        'order-1',
        { statusId: 'status-hold', note: 'wait' } as never,
        'user-1',
        'ayesha@x.test',
      ),
    );
    const b1 = await inTenant(TENANT_B, () =>
      svcB.updateStatus(
        'order-1',
        { statusId: 'status-hold', note: 'wait' } as never,
        'user-1',
        'ayesha@x.test',
      ),
    );
    assertZeroDiff('updateStatus Hold', norm(a1), norm(b1));

    const a2 = await inTenant(TENANT_A, () =>
      svcA.submitPaymentProof(
        'order-2',
        { transactionId: 'txn-1' },
        { token: 'tok-order-2-a' },
      ),
    );
    const b2 = await inTenant(TENANT_B, () =>
      svcB.submitPaymentProof(
        'order-2',
        { transactionId: 'txn-1' },
        { token: 'tok-order-2-b' },
      ),
    );
    assertZeroDiff('submitPaymentProof', norm(a2), norm(b2));

    const a3 = await inTenant(TENANT_A, () =>
      svcA.transitionOrderStatus('order-3', 'Recall', 'user-1'),
    );
    const b3 = await inTenant(TENANT_B, () =>
      svcB.transitionOrderStatus('order-3', 'Recall', 'user-1'),
    );
    assertZeroDiff('transitionOrderStatus Recall', norm(a3), norm(b3));

    for (const table of [
      'Order',
      'OrderItem',
      'OrderStaffEvent',
      'OrderStatusTransition',
    ]) {
      const cols = table === 'Order' ? '*' : '*';
      const rowsA = await h.oldQuery(
        TENANT_A,
        `SELECT ${cols} FROM "${table}" ORDER BY id`,
        [],
      );
      const rowsB = await h.oldQuery(
        TENANT_B,
        `SELECT ${cols} FROM "${table}" ORDER BY id`,
        [],
      );
      const stripIds = (rows: Record<string, unknown>[]) =>
        rows
          .map((r) => {
            const { id: _id, ...rest } = r;
            return norm(rest);
          })
          .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
      assertZeroDiff(`final ${table}`, stripIds(rowsA), stripIds(rowsB));
    }
  });

  it('isolation: cross-tenant transition/update see nothing', async () => {
    const svcB = makeService(prismaB, true);
    // order-1 exists in both tenants with same id; use a
    // B-only probe via repository-level conditional update
    // against a ghost id + RLS no-GUC posture (above).
    await expect(
      inTenant(TENANT_B, () =>
        svcB.updateStatus(
          'ghost-order',
          { statusId: 'status-hold' } as never,
          'user-1',
        ),
      ),
    ).rejects.toThrow('Order not found');
    const rows = await h.oldQuery(
      TENANT_B,
      'SELECT count(*)::text AS n FROM "Order" WHERE tenant_id = $1',
      [TENANT_A],
    );
    expect(rows[0].n).toBe('0');
  });
});
