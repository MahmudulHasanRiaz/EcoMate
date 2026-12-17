import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { PosOrdersService } from '../pos-orders.service';
import { AccountingDrizzleRepository } from '../../accounting/accounting-drizzle.repository';
import { AccountingEnabledGuard } from '../../accounting/accounting-enabled.guard';
import { PaymentJournalService } from '../../accounting/payment-journal.service';
import { StockReconciliationService } from '../../stock/stock-reconciliation.service';
import { StockRouterService } from '../../stock/stock-router.service';
import { CostingLotService } from '../../stock/costing-lot.service';
import { ensureGatewaySettlementAccount } from '../../payments/payment-account';
import { ensureGatewaySettlementAccountSql } from '../../payments/payment-account-drizzle';

/**
 * Golden twin-path, packet34-A residue (flags OFF in prod):
 * tenant A = Prisma, tenant B = Drizzle (proposed keys
 * 'pos.transfer-request', 'accounting.gate',
 * 'accounting.backfill-scan', 'stock.reconcile-scan',
 * 'stock.gate', 'stock.costing-restorable',
 * 'payments.settlement-account'), tenant C = isolation.
 * Pinned: transfer create/reuse/refusals, gate reads,
 * backfill scan exact money, reconcile scan/status/keys/delta,
 * restorable quantity, settlement create+map/no-remap with
 * credential sentinel absence, context-less stays Prisma.
 *
 * Run: PACKET34A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet34a-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET34A_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED');
CREATE TYPE "MovementDirection" AS ENUM ('IN','OUT');
CREATE TYPE "ManagedStockMovementType" AS ENUM ('ORDER_DEDUCTION','RELEASE','CANCEL_RELEASE','RETURN','RESERVE','ADJUSTMENT');
CREATE TABLE "SystemSetting" (${TENANT_COL}, "key" TEXT NOT NULL,
  "value" TEXT NOT NULL, "updatedAt" ${TS},
  PRIMARY KEY ("tenant_id", "key"));
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "type" TEXT NOT NULL DEFAULT 'simple');
CREATE TABLE "PhysicalInventory" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "variantId" TEXT, "warehouseId" TEXT NOT NULL,
  "quantity" INT NOT NULL DEFAULT 0, "reservedQuantity" INT NOT NULL DEFAULT 0);
CREATE TABLE "StockTransfer" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "idempotencyKey" TEXT NOT NULL, "sourceWarehouseId" TEXT NOT NULL,
  "destWarehouseId" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'REQUESTED',
  "notes" TEXT, "performedBy" TEXT, "requestedBy" TEXT, "orderId" TEXT,
  "createdAt" ${TS}, "completedAt" TIMESTAMP(3),
  UNIQUE ("tenant_id", "idempotencyKey"));
CREATE TABLE "StockTransferItem" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "transferId" TEXT NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT,
  "quantity" INT NOT NULL, "createdAt" ${TS});
CREATE TABLE "Account" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "code" TEXT NOT NULL, "name" TEXT NOT NULL, "type" "AccountType" NOT NULL,
  "parentId" TEXT, "description" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isGroup" BOOLEAN NOT NULL DEFAULT false, "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "createdBy" TEXT, "updatedBy" TEXT, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("tenant_id", "code"));
CREATE TABLE "PaymentGateway" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "code" TEXT NOT NULL, "name" TEXT NOT NULL, "type" TEXT NOT NULL,
  "paymentOptionType" "PaymentOptionType" NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false, "mode" TEXT NOT NULL DEFAULT 'personal',
  "phoneNumber" TEXT, "accountId" TEXT, "credentials" JSONB DEFAULT '{}'::jsonb,
  "sortOrder" INT NOT NULL DEFAULT 0, "staffAutoVerifiedOverride" BOOLEAN,
  "editAllowedOverride" BOOLEAN, "showOnStorefront" BOOLEAN NOT NULL DEFAULT true,
  "showOnAdmin" BOOLEAN NOT NULL DEFAULT true, "showOnPos" BOOLEAN NOT NULL DEFAULT true,
  "logoUrl" TEXT, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "PayrollPayment" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "amount" DECIMAL(10,2) NOT NULL, "paidAt" ${TS}, "accountId" TEXT,
  "voidedAt" TIMESTAMP(3), "journalEntryId" TEXT);
CREATE TABLE "SupplierPayment" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "amount" DECIMAL(14,2) NOT NULL, "paidAt" ${TS}, "accountId" TEXT,
  "journalEntryId" TEXT);
CREATE TABLE "Payment" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "amount" DECIMAL(10,2) NOT NULL, "recordedAt" ${TS},
  "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING', "accountId" TEXT,
  "journalEntryId" TEXT);
CREATE TABLE "OrderStatus" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL);
CREATE TABLE "Order" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "displayId" TEXT NOT NULL, "statusId" TEXT NOT NULL,
  "trashedAt" TIMESTAMP(3), "createdAt" ${TS});
CREATE TABLE "OrderItem" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL, "productId" TEXT, "variantId" TEXT,
  "managedStockReserved" BOOLEAN NOT NULL DEFAULT false,
  "managedStockDeducted" BOOLEAN NOT NULL DEFAULT false);
CREATE TABLE "OrderItemComboComponent" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "orderItemId" TEXT NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT,
  "managedStockReserved" BOOLEAN NOT NULL DEFAULT false,
  "managedStockDeducted" BOOLEAN NOT NULL DEFAULT false);
CREATE TABLE "PhysicalReservation" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'ACTIVE');
CREATE TABLE "ComboComponentPhysicalReservation" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'ACTIVE');
CREATE TABLE "ManagedStockLedger" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT, "variantId" TEXT, "quantity" INT NOT NULL,
  "direction" "MovementDirection" NOT NULL,
  "type" "ManagedStockMovementType" NOT NULL,
  "performedById" TEXT, "performedAt" ${TS});
CREATE TABLE "PhysicalInventoryLedger" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "variantId" TEXT, "warehouseId" TEXT NOT NULL,
  "quantity" INT NOT NULL, "direction" "MovementDirection" NOT NULL,
  "type" TEXT NOT NULL, "performedBy" TEXT, "createdAt" ${TS});
CREATE TYPE "CostingLotConsumptionType" AS ENUM ('FULFILLMENT','ADJUSTMENT','TRANSFER_OUT');
CREATE TABLE "CostingLotConsumption" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "costingLotId" TEXT NOT NULL DEFAULT 'lot-x',
  "type" "CostingLotConsumptionType" NOT NULL DEFAULT 'FULFILLMENT',
  "quantity" INT NOT NULL, "unitCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "referenceType" TEXT NOT NULL DEFAULT 'ORDER', "referenceId" TEXT NOT NULL DEFAULT 'ref-x',
  "cycleId" TEXT, "createdAt" ${TS}, "sourceLotId" TEXT);
CREATE TABLE "CostingLotRestoration" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "consumptionId" TEXT NOT NULL, "quantity" INT NOT NULL);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['SystemSetting','Product','PhysicalInventory','StockTransfer','StockTransferItem','Account','PaymentGateway','PayrollPayment','SupplierPayment','Payment','OrderStatus','Order','OrderItem','OrderItemComboComponent','PhysicalReservation','ComboComponentPhysicalReservation','ManagedStockLedger','PhysicalInventoryLedger','CostingLotConsumption','CostingLotRestoration'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEYS = [
  'pos.transfer-request',
  'accounting.gate',
  'accounting.backfill-scan',
  'stock.reconcile-scan',
  'stock.gate',
  'stock.costing-restorable',
  'payments.settlement-account',
];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);
const WINDOW = new Date('2026-01-01T00:00:00Z');

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    await q(
      `INSERT INTO "SystemSetting" (tenant_id,key,value) VALUES ` +
        `($1,'accounting_enabled','true'),($1,'inventory_enabled','true')`,
      [tenantId],
    );
    await q(
      `INSERT INTO "Product" (tenant_id,id,name,type) VALUES ` +
        `($1,$2,'Panjabi','simple'),($1,$3,'Shirt','variable')`,
      [tenantId, `p-${sfx}`, `pv-${sfx}`],
    );
    await q(
      `INSERT INTO "PhysicalInventory" (tenant_id,id,"productId","variantId","warehouseId",quantity,"reservedQuantity") VALUES ` +
        `($1,$2,$4,NULL,'wh-1',10,2),($1,$3,$4,NULL,'wh-2',5,0)`,
      [tenantId, `pi1-${sfx}`, `pi2-${sfx}`, `p-${sfx}`],
    );
    await q(
      `INSERT INTO "PaymentGateway" (tenant_id,id,code,name,type,"paymentOptionType",credentials) ` +
        `VALUES ($1,$2,'bkash','bKash','api','FULL_PAYMENT',$3::jsonb)`,
      [tenantId, `gw-${sfx}`, JSON.stringify({ secret: `SENTINEL-${sfx}` })],
    );
    await q(
      `INSERT INTO "PayrollPayment" (tenant_id,id,amount,"paidAt","accountId") VALUES ` +
        `($1,$2,1234.50,'2026-01-02T00:00:00Z','acc-x'),` +
        `($1,$3,10.00,'2026-01-03T00:00:00Z',NULL)`,
      [tenantId, `pp-${sfx}`, `pp-skip-${sfx}`],
    );
    await q(
      `INSERT INTO "SupplierPayment" (tenant_id,id,amount,"paidAt","accountId") ` +
        `VALUES ($1,$2,9999999999.99,'2026-01-02T00:00:00Z','acc-x')`,
      [tenantId, `sp-${sfx}`],
    );
    await q(
      `INSERT INTO "Payment" (tenant_id,id,amount,"recordedAt",status,"accountId") VALUES ` +
        `($1,$2,0.10,'2026-01-02T00:00:00Z','PAID','acc-x'),` +
        `($1,$3,-5.00,'2026-01-03T00:00:00Z','PAID','acc-x')`,
      [tenantId, `pay-${sfx}`, `pay-neg-${sfx}`],
    );
    await q(
      `INSERT INTO "OrderStatus" (tenant_id,id,name) VALUES ` +
        `($1,$2,'Delivered'),($1,$3,'Cancelled')`,
      [tenantId, `st-d-${sfx}`, `st-c-${sfx}`],
    );
    await q(
      `INSERT INTO "Order" (tenant_id,id,"displayId","statusId","createdAt") VALUES ` +
        `($1,$2,'ORD-1',$4,'2026-01-02T00:00:00Z'),` +
        `($1,$3,'ORD-2',$5,'2026-01-03T00:00:00Z')`,
      [tenantId, `ord1-${sfx}`, `ord2-${sfx}`, `st-d-${sfx}`, `st-c-${sfx}`],
    );
    await q(
      `INSERT INTO "OrderItem" (tenant_id,id,"orderId","productId","variantId","managedStockReserved","managedStockDeducted") VALUES ` +
        `($1,$2,$4,$6,NULL,true,false),($1,$3,$5,$6,'v-1',false,true)`,
      [
        tenantId,
        `oi1-${sfx}`,
        `oi2-${sfx}`,
        `ord1-${sfx}`,
        `ord2-${sfx}`,
        `p-${sfx}`,
      ],
    );
    await q(
      `INSERT INTO "OrderItemComboComponent" (tenant_id,id,"orderItemId","productId","variantId","managedStockReserved","managedStockDeducted") ` +
        `VALUES ($1,$2,$3,$4,NULL,true,false)`,
      [tenantId, `occ-${sfx}`, `oi1-${sfx}`, `p-${sfx}`],
    );
    await q(
      `INSERT INTO "PhysicalReservation" (tenant_id,id,"orderId",status) ` +
        `VALUES ($1,$2,$3,'ACTIVE')`,
      [tenantId, `pr-${sfx}`, `ord2-${sfx}`],
    );
    await q(
      `INSERT INTO "ManagedStockLedger" (tenant_id,id,"productId","variantId",quantity,direction,type,"performedById","performedAt") VALUES ` +
        `($1,$2,$4,NULL,3,'OUT','ORDER_DEDUCTION','reconcile','2026-01-02T00:00:00Z'),` +
        `($1,$3,$4,NULL,1,'IN','RETURN','reconcile','2026-01-02T01:00:00Z')`,
      [tenantId, `msl1-${sfx}`, `msl2-${sfx}`, `p-${sfx}`],
    );
    await q(
      `INSERT INTO "PhysicalInventoryLedger" (tenant_id,id,"productId","variantId","warehouseId",quantity,direction,type,"performedBy","createdAt") ` +
        `VALUES ($1,$2,$3,NULL,'wh-1',2,'OUT','DEDUCTION','reconcile','2026-01-02T00:00:00Z')`,
      [tenantId, `pil-${sfx}`, `p-${sfx}`],
    );
    await q(
      `INSERT INTO "CostingLotConsumption" (tenant_id,id,quantity) VALUES ($1,$2,10)`,
      [tenantId, `clc-${sfx}`],
    );
    await q(
      `INSERT INTO "CostingLotRestoration" (tenant_id,id,"consumptionId",quantity) VALUES ` +
        `($1,$2,$4,3),($1,$3,$4,2)`,
      [tenantId, `clr1-${sfx}`, `clr2-${sfx}`, `clc-${sfx}`],
    );
  });
}

function posService(on: boolean) {
  const stockStub = {
    checkPhysicalAvailability: async (
      productId: string,
      warehouseId: string,
      variantId?: string,
    ) => {
      const agg = await prismaA.physicalInventory.aggregate({
        where: { productId, warehouseId, ...(variantId ? { variantId } : {}) },
        _sum: { quantity: true, reservedQuantity: true },
        _count: { _all: true },
      });
      if (agg._count._all === 0)
        return {
          available: false,
          currentStock: 0,
          reserved: 0,
          availableStock: 0,
        };
      const availableStock =
        (agg._sum.quantity ?? 0) - (agg._sum.reservedQuantity ?? 0);
      return {
        available: availableStock > 0,
        currentStock: agg._sum.quantity ?? 0,
        reserved: agg._sum.reservedQuantity ?? 0,
        availableStock,
      };
    },
  };
  return new PosOrdersService(
    prismaA,
    stockStub as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined,
    undefined,
    db,
    flags(on),
  );
}

describeGolden('packet34-A residue golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet34a] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet34a',
    };
    db = new DatabaseService({ config });
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
    await seed(TENANT_C, 'c');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('pos transfer: create + reuse parity, refusals, isolation', async () => {
    const dto = (sfx: string) => ({
      items: [
        { productId: `p-${sfx}`, sourceWarehouseId: 'wh-1', quantity: 2 },
        { productId: `p-${sfx}`, sourceWarehouseId: 'wh-2', quantity: 3 },
      ],
    });
    const off = posService(false);
    const on = posService(true);
    const a = await inTenant(TENANT_A, () =>
      off.initiateTransfer(dto('a') as never, 'cashier-1', 'showroom-1'),
    );
    const b = await inTenant(TENANT_B, () =>
      on.initiateTransfer(dto('b') as never, 'cashier-1', 'showroom-1'),
    );
    const strip = (r: typeof a) =>
      r.transfers.map(({ id, productId, ...rest }) => ({
        ...rest,
        productId: productId.replace(/-[ab]$/, '-x'),
      }));
    expect(strip(b)).toEqual(strip(a));
    expect(b.count).toBe(2);
    // Re-send reuses pending headers on both paths (same ids).
    const a2 = await inTenant(TENANT_A, () =>
      off.initiateTransfer(dto('a') as never, 'cashier-1', 'showroom-1'),
    );
    const b2 = await inTenant(TENANT_B, () =>
      on.initiateTransfer(dto('b') as never, 'cashier-1', 'showroom-1'),
    );
    expect(b2.transfers.map((t) => t.id)).toEqual(b.transfers.map((t) => t.id));
    expect(a2.transfers.map((t) => t.id)).toEqual(a.transfers.map((t) => t.id));
    // Notes parity in DB.
    for (const [tenantId, id] of [
      [TENANT_A, a.transfers[0].id],
      [TENANT_B, b.transfers[0].id],
    ] as const) {
      await db.withTenant(tenantId, async (tx) => {
        const rows = await tx.query(
          `SELECT notes, status FROM "StockTransfer" WHERE tenant_id=$1 AND id=$2`,
          [tenantId, id],
        );
        expect(rows[0].notes).toBe('Transfer requested from POS — 2x Panjabi');
        expect(rows[0].status).toBe('REQUESTED');
      });
    }
    // Variable refusal + insufficient + cross-tenant invisible.
    await expect(
      inTenant(TENANT_B, () =>
        on.initiateTransfer(
          {
            items: [
              { productId: 'pv-b', sourceWarehouseId: 'wh-1', quantity: 1 },
            ],
          } as never,
          'cashier-1',
          'showroom-1',
        ),
      ),
    ).rejects.toThrow('variable product');
    await expect(
      inTenant(TENANT_B, () =>
        on.initiateTransfer(
          {
            items: [
              { productId: 'p-b', sourceWarehouseId: 'wh-2', quantity: 99 },
            ],
          } as never,
          'cashier-1',
          'showroom-1',
        ),
      ),
    ).rejects.toThrow('has only 5 available');
    await expect(
      inTenant(TENANT_C, () =>
        on.initiateTransfer(dto('b') as never, 'cashier-1', 'showroom-1'),
      ),
    ).rejects.toThrow('has only 0 available');
  });

  it('gates: accounting guard + journal isEnabled + stock router parity', async () => {
    const guardOff = new AccountingEnabledGuard(prismaA);
    const guardOn = new AccountingEnabledGuard(prismaA, db, flags(true));
    await expect(
      inTenant(TENANT_A, () => guardOff.canActivate({} as never)),
    ).resolves.toBe(true);
    await expect(
      inTenant(TENANT_B, () => guardOn.canActivate({} as never)),
    ).resolves.toBe(true);
    // Context-less flag ON stays Prisma (tenant A pool).
    await expect(guardOn.canActivate({} as never)).resolves.toBe(true);

    const journalOff = new PaymentJournalService(
      prismaA,
      undefined as never,
      undefined as never,
      db,
      flags(false),
    );
    const journalOn = new PaymentJournalService(
      prismaA,
      undefined as never,
      undefined as never,
      db,
      flags(true),
    );
    await expect(
      inTenant(TENANT_A, () => journalOff.isEnabled()),
    ).resolves.toBe(true);
    await expect(inTenant(TENANT_B, () => journalOn.isEnabled())).resolves.toBe(
      true,
    );

    const routerOff = new StockRouterService(prismaA);
    const routerOn = new StockRouterService(prismaA, db, flags(true));
    await expect(
      inTenant(TENANT_A, () => routerOff.isInventoryManagementEnabled()),
    ).resolves.toBe(true);
    await expect(
      inTenant(TENANT_B, () => routerOn.isInventoryManagementEnabled()),
    ).resolves.toBe(true);
  });

  it('backfill scan: Prisma delegates (A) vs SQL exact money (B)', async () => {
    const repo = new AccountingDrizzleRepository(db);
    const b = await repo.backfillScan(TENANT_B, 50);
    const payroll = await prismaA.payrollPayment.findMany({
      where: { journalEntryId: null, voidedAt: null, accountId: { not: null } },
      select: { id: true, amount: true },
      orderBy: { paidAt: 'desc' },
      take: 50,
    });
    const supplier = await prismaA.supplierPayment.findMany({
      where: { journalEntryId: null, accountId: { not: null } },
      select: { id: true, amount: true },
      orderBy: { paidAt: 'desc' },
      take: 50,
    });
    const receipts = await prismaA.payment.findMany({
      where: {
        journalEntryId: null,
        status: 'PAID',
        accountId: { not: null },
        amount: { gt: 0 },
      },
      select: { id: true, amount: true },
      orderBy: { recordedAt: 'desc' },
      take: 50,
    });
    const norm = (rows: any[], sfx: string) =>
      rows.map((r) => ({
        id: String(r.id).replace(`-${sfx}`, '-x'),
        amount: r.amount.toString(),
      }));
    expect(norm(b.payroll, 'b')).toEqual(norm(payroll, 'a'));
    expect(norm(b.supplier, 'b')).toEqual(norm(supplier, 'a'));
    expect(norm(b.receipts, 'b')).toEqual(norm(receipts, 'a'));
    expect(b.supplier[0].amount.toString()).toBe('9999999999.99');
    // Isolation: C scan sees only C rows.
    const c = await repo.backfillScan(TENANT_C, 50);
    expect(c.payroll.map((r) => r.id)).toEqual(['pp-c']);
  });

  it('reconcile scan/status/keys/delta + restorable parity', async () => {
    const recon = (on: boolean) =>
      new StockReconciliationService(
        prismaA,
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
        db,
        flags(on),
      );
    const off = recon(false);
    const on = recon(true);
    const a = await inTenant(TENANT_A, () => off.scanDriftedOrders());
    const b = await inTenant(TENANT_B, () => on.scanDriftedOrders());
    const strip = (rows: typeof a) => rows.map(({ id, ...rest }) => rest);
    expect(strip(b)).toEqual(strip(a));
    expect(b).toHaveLength(2);
    expect(b[0].reasons).toContain('reserved-not-deducted');
    expect(b[1].reasons).toEqual(
      expect.arrayContaining([
        'managed-flags-lingering',
        'active-physical-reservation',
      ]),
    );
    const statusA = await inTenant(TENANT_A, () =>
      (off as any).getOrderStatusName('ord1-a'),
    );
    const statusB = await inTenant(TENANT_B, () =>
      (on as any).getOrderStatusName('ord1-b'),
    );
    expect(statusB).toBe(statusA);
    const keysA = await inTenant(TENANT_A, () =>
      (off as any).batchAffectedKeys(['ord1-a', 'ord2-a']),
    );
    const keysB = await inTenant(TENANT_B, () =>
      (on as any).batchAffectedKeys(['ord1-b', 'ord2-b']),
    );
    expect(keysB.map((k: string) => k.replace('p-b', 'p-a'))).toEqual(keysA);
    const deltaA = await inTenant(TENANT_A, () =>
      (off as any).captureHealDelta(2, WINDOW),
    );
    const deltaB = await inTenant(TENANT_B, () =>
      (on as any).captureHealDelta(2, WINDOW),
    );
    const normDelta = (d: any, sfx: string) => ({
      ...d,
      perProduct: d.perProduct.map((p: any) => ({
        ...p,
        key: p.key.replace(`p-${sfx}`, 'p-x'),
      })),
    });
    expect(normDelta(deltaB, 'b')).toEqual(normDelta(deltaA, 'a'));
    expect(deltaB.deductions).toBe(5);
    expect(deltaB.restorations).toBe(1);

    const costingOff = new CostingLotService(prismaA, db, flags(false));
    const costingOn = new CostingLotService(prismaA, db, flags(true));
    await expect(
      inTenant(TENANT_A, () => costingOff.getRestorableQuantity('clc-a')),
    ).resolves.toBe(5);
    await expect(
      inTenant(TENANT_B, () => costingOn.getRestorableQuantity('clc-b')),
    ).resolves.toBe(5);
    await expect(
      inTenant(TENANT_C, () => costingOn.getRestorableQuantity('clc-b')),
    ).resolves.toBe(0);
  });

  it('settlement account: create+map parity, no remap, sentinel absence', async () => {
    const a = await inTenant(TENANT_A, () =>
      ensureGatewaySettlementAccount(prismaA, {
        id: 'gw-a',
        code: 'bkash',
        name: 'bKash',
        accountId: null,
      }),
    );
    const b = await ensureGatewaySettlementAccountSql(db, TENANT_B, {
      id: 'gw-b',
      code: 'bkash',
      name: 'bKash',
      accountId: null,
    });
    expect(b.created).toBe(true);
    expect(b.mapped).toBe(true);
    expect(a.created).toBe(true);
    expect(a.mapped).toBe(true);
    expect(JSON.stringify(b)).not.toContain('SENTINEL');
    // Second pass: existing account, never remaps.
    const b2 = await ensureGatewaySettlementAccountSql(db, TENANT_B, {
      id: 'gw-b',
      code: 'bkash',
      name: 'bKash',
      accountId: null,
    });
    expect(b2).toEqual({ accountId: null, created: false, mapped: false });
    // Gateway row mapped in DB, credentials untouched.
    await db.withTenant(TENANT_B, async (tx) => {
      const rows = await tx.query(
        `SELECT "accountId", credentials FROM "PaymentGateway" WHERE tenant_id=$1 AND id=$2`,
        [TENANT_B, 'gw-b'],
      );
      expect(rows[0].accountId).toBe(b.accountId);
      expect(rows[0].credentials).toEqual({ secret: 'SENTINEL-b' });
      const acc = await tx.query(
        `SELECT code, name, type::text AS type, "isSystem" FROM "Account" WHERE tenant_id=$1 AND id=$2`,
        [TENANT_B, b.accountId],
      );
      expect(acc[0]).toMatchObject({
        code: 'bkash',
        name: 'bKash',
        type: 'asset',
        isSystem: true,
      });
    });
    // Cross-tenant: C has no bkash account yet; B account invisible.
    await db.withTenant(TENANT_C, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "Account" WHERE tenant_id=$1 AND code='bkash'`,
        [TENANT_C],
      );
      expect(rows).toHaveLength(0);
    });
  });
});
