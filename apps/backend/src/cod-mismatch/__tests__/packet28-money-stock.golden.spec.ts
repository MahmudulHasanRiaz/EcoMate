import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { CodMismatchDrizzleRepository } from '../cod-mismatch-drizzle.repository';
import { ChannelEntitiesDrizzleRepository } from '../../channel-entities/channel-entities-drizzle.repository';
import { CommissionsDrizzleRepository } from '../../commissions/commissions-drizzle.repository';
import { CombosDrizzleRepository } from '../../combos/combos-drizzle.repository';
import { ImportDrizzleRepository } from '../../import/import-drizzle.repository';
import { SecurityDashboardDrizzleRepository } from '../../security-dashboard/services/security-dashboard-drizzle.repository';
import { EventAggregatorService } from '../../security-dashboard/services/event-aggregator.service';
import { deriveOrderDue } from '../../common/finance/order-due';
import {
  receivedReturnValue,
  RECEIVED_RETURN_STATUSES,
} from '../../common/finance/return-impact';
import { runWithTenant } from '../../tenancy/tenant-context';

/**
 * Golden equivalence + isolation, packet28 batch E (DEC-22):
 * cod-mismatch.recompute (8 sites), channel-entities.day-close
 * (2), commissions.delete-rule (2), combos.stock-guard (3),
 * import.ensure-statuses (2), security-dashboard.aggregator
 * (10) — 27 sites, all flag OFF. Tenant A = Prisma legs
 * replicated verbatim from the services (RLS alone, tenant A
 * GUC pool; aggregator = the real service), tenant B =
 * Drizzle repositories, identical seed, zero-diff except the
 * documented exact-money divergence case.
 *
 * Run: PACKET28E_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet28-money-stock.golden --runInBand
 */
const describeGolden =
  process.env.PACKET28E_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const W = '2026-12-01 10:00:00';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID');
CREATE TYPE "PosSessionStatus" AS ENUM ('open','closed','cancelled');
CREATE TYPE "WarehouseType" AS ENUM ('main','showroom','storage');
CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','CANCELLED','DELIVERED','RETURNED');
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED');
CREATE TYPE "CommissionAmountType" AS ENUM ('fixed','percent');
CREATE TYPE "LedgerStatus" AS ENUM ('draft','approved','paid');
CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED');
CREATE TYPE "SecurityEventCategory" AS ENUM ('RATE_LIMIT','AUTH','FRAUD','BLOCK','SYSTEM','WAF','BOT','THREAT_INTEL');
CREATE TYPE "SecurityEventSeverity" AS ENUM ('CRITICAL','HIGH','MEDIUM','LOW','INFO');
CREATE TYPE "SecurityActorType" AS ENUM ('IP','USER','SESSION','BROWSER_TRUST','SYSTEM');
CREATE TABLE "OrderStatus" (
  ${TENANT_COL}, id TEXT NOT NULL, name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#6B7280', "nextStatuses" JSONB DEFAULT '[]',
  "isInitial" BOOLEAN NOT NULL DEFAULT false,
  "isFinal" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrderStatus_pkey" PRIMARY KEY (id),
  CONSTRAINT "OrderStatus_tenant_name_key" UNIQUE (tenant_id, name)
);
CREATE TABLE "Warehouse" (
  ${TENANT_COL}, id TEXT NOT NULL, type "WarehouseType" NOT NULL, ${STAMPS},
  CONSTRAINT "Warehouse_pkey" PRIMARY KEY (id)
);
CREATE TABLE "PosSession" (
  ${TENANT_COL}, id TEXT NOT NULL, "showroomId" TEXT NOT NULL,
  "cashierId" TEXT NOT NULL, "openingBalance" DECIMAL(10,2) NOT NULL,
  "closingBalance" DECIMAL(10,2), "expectedBalance" DECIMAL(10,2),
  status "PosSessionStatus" NOT NULL DEFAULT 'open', "terminalId" TEXT,
  "openedAt" TIMESTAMP(3) NOT NULL, "closedAt" TIMESTAMP(3), notes TEXT,
  ${STAMPS}, CONSTRAINT "PosSession_pkey" PRIMARY KEY (id)
);
CREATE TABLE "Order" (
  ${TENANT_COL}, id TEXT NOT NULL, "statusId" TEXT NOT NULL,
  total DECIMAL(10,2) NOT NULL, "paymentStatus" "PaymentStatus" NOT NULL,
  timeline JSONB DEFAULT '[]', "posSessionId" TEXT, "showroomId" TEXT,
  ${STAMPS}, CONSTRAINT "Order_pkey" PRIMARY KEY (id)
);
CREATE TABLE "Payment" (
  ${TENANT_COL}, id TEXT NOT NULL, "orderId" TEXT NOT NULL,
  "gatewayCode" TEXT NOT NULL, amount DECIMAL(10,2) NOT NULL,
  status "PaymentStatus" NOT NULL, "appliedCreditAmount" DECIMAL(10,2),
  CONSTRAINT "Payment_pkey" PRIMARY KEY (id)
);
CREATE TABLE "Dispatch" (
  ${TENANT_COL}, id TEXT NOT NULL, "orderId" TEXT, courier "CourierService" NOT NULL,
  "consignmentId" TEXT, status "DispatchStatus" NOT NULL, "courierStatus" TEXT,
  "courierAmount" DECIMAL(10,2), ${STAMPS},
  CONSTRAINT "Dispatch_pkey" PRIMARY KEY (id)
);
CREATE TABLE "OrderItem" (
  ${TENANT_COL}, id TEXT NOT NULL, "orderId" TEXT NOT NULL,
  "productId" TEXT, "variantId" TEXT, price DECIMAL(10,2) NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1, "addonAmount" DECIMAL(10,2),
  "addonCostAmount" DECIMAL(10,2),
  CONSTRAINT "OrderItem_pkey" PRIMARY KEY (id)
);
CREATE TABLE "Return" (
  ${TENANT_COL}, id TEXT NOT NULL, "orderId" TEXT NOT NULL,
  status "ReturnStatus" NOT NULL, "receivedAt" TIMESTAMP(3),
  items JSONB NOT NULL DEFAULT '[]', ${STAMPS},
  CONSTRAINT "Return_pkey" PRIMARY KEY (id)
);
CREATE TABLE "CodMismatchAlert" (
  ${TENANT_COL}, id TEXT NOT NULL, "orderId" TEXT NOT NULL,
  courier TEXT NOT NULL, "consignmentId" TEXT NOT NULL,
  "courierAmount" DECIMAL(10,2) NOT NULL,
  "systemDue" DECIMAL(10,2) NOT NULL, status TEXT NOT NULL DEFAULT 'open',
  "resolvedBy" TEXT, "resolvedAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "CodMismatchAlert_pkey" PRIMARY KEY (id),
  CONSTRAINT "CodMismatchAlert_order_fkey" FOREIGN KEY ("orderId")
    REFERENCES "Order"(id) ON DELETE CASCADE
);
CREATE TABLE "CommissionRule" (
  ${TENANT_COL}, id TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "triggerStatusId" TEXT, "amountType" "CommissionAmountType" NOT NULL,
  amount DECIMAL(10,2) NOT NULL, "valueBasis" TEXT NOT NULL DEFAULT 'order_total',
  "minOrderAmount" DECIMAL(10,2), "capPerOrder" DECIMAL(10,2),
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdById" TEXT, ${STAMPS},
  CONSTRAINT "CommissionRule_pkey" PRIMARY KEY (id)
);
CREATE TABLE "CommissionEarning" (
  ${TENANT_COL}, id TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "ruleId" TEXT NOT NULL, "orderId" TEXT NOT NULL,
  amount DECIMAL(10,2) NOT NULL, status "LedgerStatus" NOT NULL DEFAULT 'approved',
  "payslipId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CommissionEarning_pkey" PRIMARY KEY (id),
  CONSTRAINT "CommissionEarning_rule_fkey" FOREIGN KEY ("ruleId")
    REFERENCES "CommissionRule"(id) ON DELETE CASCADE
);
CREATE TABLE "Product" (
  ${TENANT_COL}, id TEXT NOT NULL, name TEXT NOT NULL,
  "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'MANAGED_STOCK',
  stock INTEGER NOT NULL DEFAULT 0, "reservedStock" INTEGER NOT NULL DEFAULT 0,
  "manageStock" BOOLEAN NOT NULL DEFAULT false, ${STAMPS},
  CONSTRAINT "Product_pkey" PRIMARY KEY (id)
);
CREATE TABLE "ProductVariant" (
  ${TENANT_COL}, id TEXT NOT NULL, "productId" TEXT NOT NULL,
  stock INTEGER NOT NULL DEFAULT 0, "reservedStock" INTEGER NOT NULL DEFAULT 0,
  ${STAMPS}, CONSTRAINT "ProductVariant_pkey" PRIMARY KEY (id)
);
CREATE TABLE "PhysicalInventory" (
  ${TENANT_COL}, id TEXT NOT NULL, "productId" TEXT NOT NULL,
  "variantId" TEXT, "warehouseId" TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0,
  "reservedQuantity" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "PhysicalInventory_pkey" PRIMARY KEY (id)
);
CREATE TABLE "SystemSetting" (
  ${TENANT_COL}, key TEXT NOT NULL, value TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SystemSetting_pkey" PRIMARY KEY (tenant_id, key)
);
CREATE TABLE "SecurityEvent" (
  ${TENANT_COL}, id TEXT NOT NULL, tenant TEXT NOT NULL DEFAULT 'default',
  "eventType" TEXT NOT NULL, severity "SecurityEventSeverity" NOT NULL, category "SecurityEventCategory" NOT NULL,
  source TEXT NOT NULL, "timestamp" TIMESTAMPTZ(6) NOT NULL,
  "actorType" "SecurityActorType" NOT NULL, "retentionOverride" BOOLEAN NOT NULL DEFAULT false,
  "dedupKey" TEXT NOT NULL, "createdAt" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "SecurityEvent_pkey" PRIMARY KEY (id),
  CONSTRAINT "SecurityEvent_tenant_dedup_key" UNIQUE (tenant_id, "dedupKey")
);
CREATE TABLE "SecurityEventHourly" (
  ${TENANT_COL}, id TEXT NOT NULL, tenant TEXT NOT NULL DEFAULT 'default',
  bucket TIMESTAMPTZ(6) NOT NULL, "eventType" TEXT NOT NULL,
  severity "SecurityEventSeverity" NOT NULL, category "SecurityEventCategory" NOT NULL,
  count INTEGER NOT NULL DEFAULT 0, "updatedAt" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "SecurityEventHourly_pkey" PRIMARY KEY (id),
  CONSTRAINT "SecurityEventHourly_key" UNIQUE
    (tenant_id, tenant, bucket, "eventType", severity, category)
);
CREATE TABLE "SecurityEventDaily" (
  ${TENANT_COL}, id TEXT NOT NULL, tenant TEXT NOT NULL DEFAULT 'default',
  date DATE NOT NULL, "eventType" TEXT NOT NULL,
  severity "SecurityEventSeverity" NOT NULL, category "SecurityEventCategory" NOT NULL,
  count INTEGER NOT NULL DEFAULT 0, "updatedAt" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "SecurityEventDaily_pkey" PRIMARY KEY (id),
  CONSTRAINT "SecurityEventDaily_key" UNIQUE
    (tenant_id, tenant, date, "eventType", severity, category)
);
CREATE TABLE "SecurityBlockDaily" (
  ${TENANT_COL}, id TEXT NOT NULL, tenant TEXT NOT NULL DEFAULT 'default',
  date DATE NOT NULL, "blockSource" TEXT NOT NULL, "targetType" TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0, "updatedAt" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "SecurityBlockDaily_pkey" PRIMARY KEY (id),
  CONSTRAINT "SecurityBlockDaily_key" UNIQUE
    (tenant_id, tenant, date, "blockSource", "targetType")
);
CREATE TABLE "SecurityRetentionPolicy" (
  ${TENANT_COL}, id TEXT NOT NULL, tenant TEXT NOT NULL DEFAULT 'default',
  category "SecurityEventCategory" NOT NULL, severity "SecurityEventSeverity" NOT NULL,
  "retentionDays" INTEGER NOT NULL DEFAULT 30, "criticalRetentionDays" INTEGER,
  CONSTRAINT "SecurityRetentionPolicy_pkey" PRIMARY KEY (id),
  CONSTRAINT "SecurityRetentionPolicy_key" UNIQUE (tenant_id, category, severity)
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['OrderStatus','Warehouse','PosSession','Order',
    'Payment','Dispatch','OrderItem','Return','CodMismatchAlert',
    'CommissionRule','CommissionEarning','Product','ProductVariant',
    'PhysicalInventory','SystemSetting','SecurityEvent',
    'SecurityEventHourly','SecurityEventDaily','SecurityBlockDaily',
    'SecurityRetentionPolicy'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const DAY = new Date('2026-12-16T18:00:00.000Z'); // Dhaka 2026-12-17 start
const NEXT = new Date(DAY.getTime() + 86400000);

async function seed(tenantId: string, sfx: string) {
  const old = new Date(Date.now() - 40 * 86400000).toISOString();
  const recent = new Date(Date.now() - 3600000).toISOString();
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "OrderStatus" (id,name,"createdAt") VALUES
       ('st-pending-${sfx}','Pending',$1),('st-conf-${sfx}','Confirmed',$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "Warehouse" (id,type,"createdAt","updatedAt") VALUES
       ('show-${sfx}','showroom',$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "PosSession" (id,"showroomId","cashierId","openingBalance",
       status,"openedAt","createdAt","updatedAt") VALUES
       ('ses1-${sfx}','show-${sfx}','cash1',500.00,'open','2026-12-17 02:00:00',$1,$1),
       ('ses2-${sfx}','show-${sfx}','cash2',100.10,'open','2026-12-17 03:00:00',$1,$1),
       ('ses3-${sfx}','show-${sfx}','cash1',50.00,'closed','2026-12-17 01:00:00',$1,$1)`,
      [W],
    );
    // COD order: due = 1000 - 200 paid - 50 credit - 110 returns = 640
    await tx.query(
      `INSERT INTO "Order" (id,"statusId",total,"paymentStatus",timeline,
       "posSessionId","showroomId","createdAt","updatedAt") VALUES
       ('ord1-${sfx}','st-conf-${sfx}',1000.00,'PARTIAL_PAID','[]','ses1-${sfx}','show-${sfx}',$1,$1),
       ('ord2-${sfx}','st-conf-${sfx}',100.10,'PARTIAL_PAID','[]','ses1-${sfx}','show-${sfx}',$1,$1),
       ('ord3-${sfx}','st-conf-${sfx}',250.20,'PAID','[]','ses2-${sfx}','show-${sfx}',$1,$1),
       ('ord4-${sfx}','st-conf-${sfx}',0.20,'PAID','[]','ses1-${sfx}','show-${sfx}',$1,$1),
       ('ord5-${sfx}','st-conf-${sfx}',999.00,'PAID','[]','ses3-${sfx}','show-${sfx}',$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "Payment" (id,"orderId","gatewayCode",amount,status,"appliedCreditAmount") VALUES
       ('pay1-${sfx}','ord1-${sfx}','cash',200.00,'PAID',50.00),
       ('pay2-${sfx}','ord1-${sfx}','courier_settlement',999.00,'PAID',NULL),
       ('pay3-${sfx}','ord1-${sfx}','bkash',300.00,'PENDING',NULL),
       ('pay4-${sfx}','ord2-${sfx}','cash',0.20,'PAID',NULL)`,
    );
    await tx.query(
      `INSERT INTO "OrderItem" (id,"orderId","productId","variantId",price,quantity,"addonAmount","addonCostAmount") VALUES
       ('item1-${sfx}','ord1-${sfx}','prod-managed-${sfx}',NULL,100.00,3,30.00,NULL)`,
    );
    await tx.query(
      `INSERT INTO "Return" (id,"orderId",status,"receivedAt",items,"createdAt","updatedAt") VALUES
       ('ret1-${sfx}','ord1-${sfx}','RECEIVED','2026-12-05 10:00:00',
        '[{"productId":"prod-managed-${sfx}","quantity":1}]'::jsonb,$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "Dispatch" (id,"orderId",courier,"consignmentId",status,
       "courierStatus","courierAmount","createdAt","updatedAt") VALUES
       ('dsp1-${sfx}','ord1-${sfx}','pathao','CONS-1','DISPATCHED','delivered',600.00,$1,$1),
       ('dsp2-${sfx}','ord1-${sfx}','pathao','CONS-2','DISPATCHED','delivered_approval_pending',1.00,$1,$1),
       ('dsp3-${sfx}','ord1-${sfx}','pathao','CONS-3','DISPATCHED','delivered',NULL,$1,$1),
       ('dsp4-${sfx}','ord2-${sfx}','steadfast','CONS-4','DISPATCHED','delivered',99.90,$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "CodMismatchAlert" (id,"orderId",courier,"consignmentId",
       "courierAmount","systemDue",status,"createdAt","updatedAt") VALUES
       ('alert1-${sfx}','ord1-${sfx}','pathao','CONS-1',590.00,630.00,'open',$1,$1),
       ('alert2-${sfx}','ord1-${sfx}','pathao','CONS-STALE',10.00,20.00,'open',$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "CommissionRule" (id,"employeeId","amountType",amount,"createdAt","updatedAt") VALUES
       ('rule1-${sfx}','emp1','percent',5.00,$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "CommissionEarning" (id,"employeeId","ruleId","orderId",amount,"createdAt") VALUES
       ('earn1-${sfx}','emp1','rule1-${sfx}','ord1-${sfx}',25.00,$1),
       ('earn2-${sfx}','emp1','rule1-${sfx}','ord2-${sfx}',10.00,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "Product" (id,name,"availabilityMode",stock,"reservedStock","manageStock","createdAt","updatedAt") VALUES
       ('prod-managed-${sfx}','Managed','MANAGED_STOCK',10,2,true,$1,$1),
       ('prod-ic-${sfx}','Physical','INVENTORY_CONTROLLED',0,0,true,$1,$1),
       ('prod-out-${sfx}','Out','ALWAYS_OUT_OF_STOCK',0,0,false,$1,$1),
       ('prod-always-${sfx}','Always','ALWAYS_IN_STOCK',0,0,false,$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "ProductVariant" (id,"productId",stock,"reservedStock","createdAt","updatedAt") VALUES
       ('var1-${sfx}','prod-managed-${sfx}',4,1,$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "PhysicalInventory" (id,"productId","variantId","warehouseId",quantity,"reservedQuantity","createdAt","updatedAt") VALUES
       ('phys1-${sfx}','prod-ic-${sfx}',NULL,'show-${sfx}',7,2,$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "SystemSetting" (key,value,"updatedAt") VALUES
       ('inventory_enabled','true',$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "SecurityEvent" (id,tenant,"eventType",severity,category,
       source,"timestamp","actorType","retentionOverride","dedupKey","createdAt") VALUES
       ('sev1-${sfx}',$1,'login_failed','LOW','AUTH','test','2026-12-10T10:15:00Z','USER',false,'dk1-${sfx}',$2),
       ('sev2-${sfx}',$1,'login_failed','LOW','AUTH','test','2026-12-10T10:45:00Z','USER',false,'dk2-${sfx}',$2),
       ('sev3-${sfx}',$1,'rate_limited','INFO','RATE_LIMIT','test','2026-12-10T11:05:00Z','IP',false,'dk3-${sfx}',$3),
       ('sev4-${sfx}',$1,'rate_limited','INFO','RATE_LIMIT','test','2026-12-10T11:20:00Z','IP',true,'dk4-${sfx}',$3),
       ('sev5-${sfx}',$1,'rate_limited','INFO','RATE_LIMIT','test',$2,'IP',false,'dk5-${sfx}',$2)`,
      [tenantId, recent, old],
    );
    await tx.query(
      `INSERT INTO "SecurityRetentionPolicy" (id,tenant,category,severity,"retentionDays","criticalRetentionDays") VALUES
       ('pol1-${sfx}',$1,'RATE_LIMIT','INFO',30,NULL)`,
      [tenantId],
    );
    await tx.query(
      `INSERT INTO "SecurityEventHourly" (id,tenant,bucket,"eventType",severity,category,count,"updatedAt") VALUES
       ('hr-stale-${sfx}',$1,'2020-01-01T00:00:00Z','x','LOW','AUTH',9,NOW())`,
      [tenantId],
    );
    await tx.query(
      `INSERT INTO "SecurityEventDaily" (id,tenant,date,"eventType",severity,category,count,"updatedAt") VALUES
       ('dy-stale-${sfx}',$1,'2020-01-01','x','LOW','AUTH',9,NOW())`,
      [tenantId],
    );
    await tx.query(
      `INSERT INTO "SecurityBlockDaily" (id,tenant,date,"blockSource","targetType",count,"updatedAt") VALUES
       ('bl-stale-${sfx}',$1,'2020-01-01','auto','ip',9,NOW())`,
      [tenantId],
    );
  });
}

const norm = (v: unknown) =>
  JSON.parse(
    JSON.stringify(v ?? null, (_k, val) =>
      val && typeof val === 'object' && val.constructor?.name === 'Decimal'
        ? String(val)
        : val,
    )
      .replace(/-(a|b)"/g, '-X"')
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
        'UUID',
      ),
  ) as unknown;

async function alertsOf(tenantId: string, orderId: string) {
  return db.withTenant(tenantId, async (tx) => {
    const rows = await tx.query(
      `SELECT courier, "consignmentId", "courierAmount"::text AS ca, ` +
        `"systemDue"::text AS sd, status FROM "CodMismatchAlert" ` +
        `WHERE tenant_id = $1 AND "orderId" = $2 ORDER BY "consignmentId"`,
      [tenantId, orderId],
    );
    const ord = await tx.query(
      `SELECT timeline FROM "Order" WHERE tenant_id = $1 AND id = $2`,
      [tenantId, orderId],
    );
    return {
      rows,
      timeline: (ord[0].timeline as { event: string }[]).map((t) => t.event),
    };
  });
}

/** Prisma recompute legs verbatim (service body, select subsets). */
async function prismaRecompute(orderId: string) {
  const order = await prismaA.order.findFirst({
    where: { id: orderId },
    select: {
      total: true,
      paymentStatus: true,
      payments: {
        select: {
          amount: true,
          status: true,
          gatewayCode: true,
          appliedCreditAmount: true,
        },
      },
      dispatches: {
        select: {
          courier: true,
          consignmentId: true,
          status: true,
          courierStatus: true,
          courierAmount: true,
        },
      },
      status: { select: { name: true } },
      items: {
        select: {
          productId: true,
          variantId: true,
          price: true,
          quantity: true,
          addonAmount: true,
          addonCostAmount: true,
        },
      },
      returns: {
        where: { status: { in: [...RECEIVED_RETURN_STATUSES] } },
        select: { id: true, status: true, receivedAt: true, items: true },
      },
    },
  });
  if (!order) return [];
  const systemDue = deriveOrderDue({
    total: Number(order.total),
    payments: order.payments.map((p: any) => ({
      ...p,
      amount: Number(p.amount),
      appliedCreditAmount:
        p.appliedCreditAmount == null ? null : Number(p.appliedCreditAmount),
    })),
    receivedReturnValue: receivedReturnValue({
      returns: order.returns,
      orderItems: order.items.map((i: any) => ({
        ...i,
        price: Number(i.price),
        addonAmount: i.addonAmount == null ? null : Number(i.addonAmount),
        addonCostAmount:
          i.addonCostAmount == null ? null : Number(i.addonCostAmount),
      })),
    }),
    cancelled: order.status?.name === 'Cancelled',
    paymentStatus: order.paymentStatus ?? null,
  }).due;
  const unsettled = (s: string | null) => {
    const v = String(s ?? '')
      .trim()
      .toLowerCase();
    return v === 'exceptional' || v.endsWith('_approval_pending');
  };
  const live = order.dispatches.filter(
    (d: any) => d.status !== 'CANCELLED' && !unsettled(d.courierStatus),
  );
  const out: any[] = [];
  for (const d of live) {
    if (d.courierAmount == null) continue;
    const courierAmount = Number(d.courierAmount);
    if (courierAmount !== systemDue) {
      const existing = await prismaA.codMismatchAlert.findFirst({
        where: { orderId, consignmentId: d.consignmentId, status: 'open' },
      });
      const amountsChanged =
        !existing ||
        Number(existing.courierAmount) !== courierAmount ||
        Number(existing.systemDue) !== systemDue;
      const row = existing
        ? await prismaA.codMismatchAlert.update({
            where: { id: existing.id },
            data: { courierAmount, systemDue },
          })
        : await prismaA.codMismatchAlert.create({
            data: {
              orderId,
              courier: String(d.courier),
              consignmentId: d.consignmentId,
              courierAmount,
              systemDue,
              status: 'open',
            },
          });
      out.push(row);
      if (amountsChanged) {
        const o = await prismaA.order.findFirst({
          where: { id: orderId },
          select: { timeline: true },
        });
        const arr = Array.isArray(o?.timeline) ? [...o.timeline] : [];
        arr.push({
          event: `COD mismatch raised: courier ৳${courierAmount} vs due ৳${systemDue} (${d.consignmentId})`,
          at: new Date().toISOString(),
        });
        await prismaA.order.update({
          where: { id: orderId },
          data: { timeline: arr },
          select: { id: true },
        });
      }
    }
  }
  const open = await prismaA.codMismatchAlert.findMany({
    where: { orderId, status: 'open' },
  });
  for (const a of open) {
    const still = live.some(
      (d: any) =>
        d.consignmentId === a.consignmentId &&
        d.courierAmount != null &&
        Number(d.courierAmount) !== systemDue,
    );
    if (!still) {
      await prismaA.codMismatchAlert.update({
        where: { id: a.id },
        data: { status: 'cleared' },
      });
    }
  }
  return out;
}

describeGolden('packet28e money/stock pinned legs golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet28e] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet28e',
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
    prismaA.isRestoreWriteBlocked = async () => false;
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('cod-mismatch.recompute zero-diff (raise/update/clear/skip)', async () => {
    const repo = new CodMismatchDrizzleRepository(db);
    const aOut = await prismaRecompute('ord1-a');
    const bOut = await repo.recompute(TENANT_B, 'ord1-b');
    expect(aOut).toHaveLength(1);
    expect(bOut).toHaveLength(1);
    assertZeroDiff(
      'cod alerts+timeline',
      norm(await alertsOf(TENANT_A, 'ord1-a')),
      norm(await alertsOf(TENANT_B, 'ord1-b')),
    );
    // Idempotent second run: no new timeline entry either path.
    await prismaRecompute('ord1-a');
    await repo.recompute(TENANT_B, 'ord1-b');
    assertZeroDiff(
      'cod idempotent',
      norm(await alertsOf(TENANT_A, 'ord1-a')),
      norm(await alertsOf(TENANT_B, 'ord1-b')),
    );
  });

  it('cod exact-money divergence: float raises, exact does not', async () => {
    const repo = new CodMismatchDrizzleRepository(db);
    await prismaRecompute('ord2-a'); // 100.10-0.20 float != 99.90
    await repo.recompute(TENANT_B, 'ord2-b'); // exact 99.90 == 99.90
    const a = await alertsOf(TENANT_A, 'ord2-a');
    const b = await alertsOf(TENANT_B, 'ord2-b');
    expect(a.rows).toHaveLength(1);
    expect(b.rows).toHaveLength(0);
  });

  it('channel-entities.day-close zero-diff exact balances', async () => {
    // Prisma legs verbatim.
    const sessions = await prismaA.posSession.findMany({
      where: { showroomId: 'show-a', openedAt: { gte: DAY, lt: NEXT } },
      select: { id: true, status: true, openingBalance: true },
    });
    let closedA = 0;
    for (const s of sessions.filter((x: any) => x.status === 'open')) {
      const agg = await prismaA.order.aggregate({
        where: { posSessionId: s.id, paymentStatus: 'PAID' },
        _sum: { total: true },
      });
      await prismaA.posSession.update({
        where: { id: s.id },
        data: {
          status: 'closed',
          closedAt: new Date(),
          expectedBalance:
            Number(s.openingBalance) + Number(agg._sum.total ?? 0),
          closingBalance: 123.45,
          notes: 'z-close',
        },
      });
      closedA += 1;
    }
    const repo = new ChannelEntitiesDrizzleRepository(db);
    const closedB = await repo.dayClose(TENANT_B, 'show-b', DAY, NEXT, {
      closingBalance: 123.45,
      notes: 'z-close',
    });
    expect(closedB).toBe(closedA);
    const shape = async (tenantId: string) =>
      db.withTenant(tenantId, async (tx) =>
        tx.query(
          `SELECT id, status, "openingBalance"::text AS ob, ` +
            `"closingBalance"::text AS cb, "expectedBalance"::text AS eb, ` +
            `notes, ("closedAt" IS NOT NULL) AS has_closed ` +
            `FROM "PosSession" WHERE tenant_id = $1 ORDER BY id`,
          [tenantId],
        ),
      );
    assertZeroDiff(
      'dayClose sessions',
      norm(await shape(TENANT_A)),
      norm(await shape(TENANT_B)),
    );
  });

  it('commissions.delete-rule zero-diff incl. earning cascade', async () => {
    const existing = await prismaA.commissionRule.findFirst({
      where: { id: 'rule1-a' },
    });
    expect(existing).toBeTruthy();
    await prismaA.commissionRule.delete({ where: { id: 'rule1-a' } });
    const repo = new CommissionsDrizzleRepository(db);
    const res = await repo.deleteLegacyRule(TENANT_B, 'rule1-b');
    expect(res).toEqual({ success: true, id: 'rule1-b' });
    const counts = async (tenantId: string) =>
      db.withTenant(tenantId, async (tx) => ({
        rules: (
          await tx.query(
            `SELECT count(*)::int AS c FROM "CommissionRule" WHERE tenant_id=$1`,
            [tenantId],
          )
        )[0].c,
        earnings: (
          await tx.query(
            `SELECT count(*)::int AS c FROM "CommissionEarning" WHERE tenant_id=$1`,
            [tenantId],
          )
        )[0].c,
      }));
    assertZeroDiff(
      'deleteRule cascade',
      await counts(TENANT_A),
      await counts(TENANT_B),
    );
    await expect(repo.deleteLegacyRule(TENANT_B, 'rule1-b')).rejects.toThrow(
      'Commission rule not found',
    );
  });

  it('combos.stock-guard pass + error messages', async () => {
    const repo = new CombosDrizzleRepository(db);
    const ok = [
      { productId: 'prod-managed-b', variantId: 'var1-b', quantity: 3 },
      { productId: 'prod-ic-b', quantity: 5 },
      { productId: 'prod-always-b', quantity: 999 },
    ];
    await expect(
      repo.validateComboItems(TENANT_B, ok),
    ).resolves.toBeUndefined();
    const cases: [any[], string][] = [
      [[{ productId: 'nope-b', quantity: 1 }], 'Product nope-b not found'],
      [
        [{ productId: 'prod-managed-b', variantId: 'varX', quantity: 1 }],
        'Variant varX does not belong to product prod-managed-b',
      ],
      [
        [{ productId: 'prod-out-b', quantity: 1 }],
        'Product "Out" is always out of stock and cannot be added to a combo',
      ],
      [
        [{ productId: 'prod-ic-b', quantity: 6 }],
        'Insufficient stock for product "Physical"',
      ],
      [
        [{ productId: 'prod-managed-b', variantId: 'var1-b', quantity: 4 }],
        'Insufficient stock for product "Managed"',
      ],
      [
        [{ productId: 'prod-managed-b', quantity: 9 }],
        'Insufficient stock for product "Managed"',
      ],
    ];
    for (const [items, message] of cases) {
      await expect(repo.validateComboItems(TENANT_B, items)).rejects.toThrow(
        message,
      );
    }
  });

  it('import.ensure-statuses zero-diff + idempotent', async () => {
    const wanted = [
      'Delivered',
      'Cancelled',
      'Returned',
      'Confirmed',
      'Shipping',
      'Hold',
      'Pending',
    ].map((name) => ({ name, color: '#123456' }));
    // Prisma legs verbatim.
    const existing = await prismaA.orderStatus.findMany({
      select: { id: true, name: true },
    });
    const nameToIdA = new Map(existing.map((s: any) => [s.name, s.id]));
    const createdA: string[] = [];
    for (const { name, color } of wanted) {
      if (!nameToIdA.has(name)) {
        const created = await prismaA.orderStatus.create({
          data: { name, color, sortOrder: 0, nextStatuses: [] },
        });
        nameToIdA.set(name, created.id);
        createdA.push(name);
      }
    }
    const repo = new ImportDrizzleRepository(db);
    const first = await repo.ensureStatuses(TENANT_B, wanted);
    expect(first.created.sort()).toEqual(createdA.sort());
    expect([...first.nameToId.keys()].sort()).toEqual(
      [...nameToIdA.keys()].sort(),
    );
    const second = await repo.ensureStatuses(TENANT_B, wanted);
    expect(second.created).toEqual([]);
    const shape = async (tenantId: string) =>
      db.withTenant(tenantId, async (tx) =>
        tx.query(
          `SELECT name, color, "sortOrder", "nextStatuses"::text AS ns, ` +
            `"isInitial", "isFinal" FROM "OrderStatus" ` +
            `WHERE tenant_id = $1 ORDER BY name`,
          [tenantId],
        ),
      );
    // Pre-existing Pending/Confirmed colours differ by seed on
    // both tenants identically; created rows share #123456.
    assertZeroDiff(
      'ensureStatuses rows',
      norm(await shape(TENANT_A)),
      norm(await shape(TENANT_B)),
    );
  });

  it('security-dashboard.aggregator recalc + cleanup zero-diff', async () => {
    const from = new Date('2026-12-10T00:00:00Z');
    const to = new Date('2026-12-11T00:00:00Z');
    const aggA = new EventAggregatorService(prismaA);
    const flagsStub = {
      isClosureEnabled: () => true,
    } as never;
    const aggB = new EventAggregatorService(prismaA, db, flagsStub);
    const hourlyA = await aggA.recalculateHourly(from, to);
    const hourlyB = await runWithTenant({ tenantId: TENANT_B, slug: 'b' }, () =>
      aggB.recalculateHourly(from, to),
    );
    expect(hourlyB).toBe(hourlyA);
    const dailyA = await aggA.recalculateDaily(from, to);
    const dailyB = await runWithTenant({ tenantId: TENANT_B, slug: 'b' }, () =>
      aggB.recalculateDaily(from, to),
    );
    expect(dailyB).toBe(dailyA);
    const cleanA = await aggA.cleanExpiredEvents();
    const cleanB = await runWithTenant({ tenantId: TENANT_B, slug: 'b' }, () =>
      aggB.cleanExpiredEvents(),
    );
    expect(cleanB).toEqual(cleanA);
    expect(cleanA.deleted).toBe(1); // sev3 only; override+recent kept
    const shape = async (tenantId: string) =>
      db.withTenant(tenantId, async (tx) => ({
        hourly: await tx.query(
          `SELECT tenant, bucket::text AS bucket, "eventType", ` +
            `severity, category, count FROM "SecurityEventHourly" ` +
            `WHERE tenant_id=$1 ORDER BY bucket, "eventType"`,
          [tenantId],
        ),
        daily: await tx.query(
          `SELECT tenant, date::text AS date, "eventType", severity, ` +
            `category, count FROM "SecurityEventDaily" ` +
            `WHERE tenant_id=$1 ORDER BY date, "eventType"`,
          [tenantId],
        ),
        block: await tx.query(
          `SELECT count(*)::int AS c FROM "SecurityBlockDaily" WHERE tenant_id=$1`,
          [tenantId],
        ),
        events: await tx.query(
          `SELECT id FROM "SecurityEvent" WHERE tenant_id=$1 ORDER BY id`,
          [tenantId],
        ),
      }));
    const a = norm(await shape(TENANT_A)) as any;
    const b = norm(await shape(TENANT_B)) as any;
    // tenant column carries the tenant UUID; normalise it away.
    for (const row of [...a.hourly, ...a.daily]) row.tenant = 'T';
    for (const row of [...b.hourly, ...b.daily]) row.tenant = 'T';
    assertZeroDiff('aggregator state', a, b);
  });

  it('isolation: cross-tenant ids read as absent', async () => {
    const cod = new CodMismatchDrizzleRepository(db);
    await expect(cod.recompute(TENANT_B, 'ord1-a')).resolves.toEqual([]);
    await expect(cod.recompute(TENANT_C, 'ord1-b')).resolves.toEqual([]);
    const chan = new ChannelEntitiesDrizzleRepository(db);
    await expect(
      chan.dayClose(TENANT_B, 'show-a', DAY, NEXT, {}),
    ).rejects.toThrow('Showroom not found');
    const comm = new CommissionsDrizzleRepository(db);
    await expect(comm.deleteLegacyRule(TENANT_C, 'rule1-b')).rejects.toThrow(
      'Commission rule not found',
    );
    const combos = new CombosDrizzleRepository(db);
    await expect(
      combos.validateComboItems(TENANT_B, [
        { productId: 'prod-managed-a', quantity: 1 },
      ]),
    ).rejects.toThrow('Product prod-managed-a not found');
    const sec = new SecurityDashboardDrizzleRepository(db);
    await expect(sec.retentionPolicies(TENANT_C)).resolves.toEqual([]);
  });
});
