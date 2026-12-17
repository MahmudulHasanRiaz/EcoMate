import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { CourierManagerDrizzleRepository } from '../../src/courier-manager/courier-manager-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet9 batch B
 * (PLAN-v3 §5/§3, DEC-22): courier-manager 'courier-manager.reads'
 * closure — WebhookAttempt CRUD/summary/recent/detail/cleanup,
 * CourierReportCache read/upsert/smart-scale, SystemSetting
 * value/upsert, CourierChannelAssignment list/create/update/
 * delete with the id/courier/label/enabled-only account assert.
 * Packet11-C adds the 48-read expansion: channel-options sources,
 * tracking order/cache, manager probes, controller lookup and
 * webhook order/dispatch resolution (Order/Dispatch/OrderStatus/
 * Return/Store/Warehouse/SalesChannelEntity below).
 * Secrets (CourierCredentials, credential-set *Enc columns,
 * CourierAuthToken), all writes and settlement are NOT in this
 * closure and not covered here; the
 * credential-set table below carries its *Enc columns precisely
 * so the assert's narrow select is exercised against the real
 * shape.
 *
 * New path = CourierManagerDrizzleRepository on
 * DatabaseService.withTenant (explicit tenant_id predicate +
 * RLS). Old-shape reads = parameterized SQL on a raw pg client
 * with the tenant GUC set tx-locally by hand and NO explicit
 * tenant predicate — what Prisma effectively executes under RLS
 * alone — mapped in JS to the Prisma select shape.
 * Canonical-JSON zero-diff required on reads; writes are proven
 * by read-back state, cross-tenant invisibility, P2002 replay
 * parity and exact counts.
 *
 * FK constraints deliberately omitted (packet6/7/8 precedent) so
 * corrupt cross-tenant references can exist; column
 * types/defaults/uniques/PKs/enums mirror prisma/schema.prisma
 * (WebhookAttempt, CourierReportCache, SystemSetting,
 * CourierChannelAssignment, CourierCredentialSet); RLS/guard
 * posture mirrors 0002_rls_and_tenant_guards.
 *
 * Deliberate deviations, both sides equally (stabilisations
 * inside previously-unspecified Prisma order): id DESC tiebreak
 * on attempt lists/summary, id ASC on assignments/smart-scale.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

const TENANT_TABLES = [
  'WebhookAttempt', 'CourierReportCache', 'SystemSetting',
  'CourierChannelAssignment', 'CourierCredentialSet',
  'Order', 'OrderStatus', 'Dispatch', 'Return',
  'Store', 'Warehouse', 'SalesChannelEntity',
];

const TENANT_COL =
  `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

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

CREATE TYPE "WebhookAttemptOutcome" AS ENUM (
  'SUCCESS','AUTH_FAILED','AUTH_HEADER_MISSING','AUTH_FORMAT_INVALID',
  'RATE_LIMITED','PAYLOAD_INVALID','ORDER_NOT_FOUND','PROCESSING_ERROR',
  'SKIPPED','UNKNOWN_ERROR');
CREATE TYPE "WebhookAttemptStage" AS ENUM (
  'RATE_LIMIT','AUTH','PAYLOAD','ORDER_RESOLUTION','PROCESSING','RESPONSE');

CREATE TABLE "WebhookAttempt" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "courier" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3), "durationMs" INTEGER,
    "method" TEXT NOT NULL DEFAULT 'POST', "path" TEXT NOT NULL,
    "responseStatus" INTEGER,
    "outcome" "WebhookAttemptOutcome" NOT NULL DEFAULT 'UNKNOWN_ERROR',
    "failureStage" "WebhookAttemptStage",
    "correlationId" TEXT, "sourceIp" TEXT, "authResult" TEXT,
    "notificationType" TEXT, "consignmentId" TEXT, "invoice" TEXT,
    "courierEvent" TEXT, "message" TEXT,
    "isDuplicate" BOOLEAN NOT NULL DEFAULT false,
    "idempotencyKey" TEXT,
    CONSTRAINT "WebhookAttempt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WebhookAttempt_tenant_id_courier_idempotencyKey_key"
  ON "WebhookAttempt"("tenant_id", "courier", "idempotencyKey");

CREATE TABLE "CourierReportCache" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "courier" TEXT NOT NULL, "phone" TEXT NOT NULL,
    "report" JSONB NOT NULL, "courierStatus" TEXT,
    "fetchedAt" TIMESTAMP(3) NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CourierReportCache_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CourierReportCache_tenant_id_courier_phone_key"
  ON "CourierReportCache"("tenant_id", "courier", "phone");

CREATE TABLE "SystemSetting" (
    ${TENANT_COL},
    "key" TEXT NOT NULL, "value" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("tenant_id", "key")
);

CREATE TABLE "CourierCredentialSet" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "courier" TEXT NOT NULL DEFAULT 'steadfast',
    "label" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true,
    "mode" TEXT NOT NULL DEFAULT 'production',
    "credentialsEnc" TEXT, "apiKeyEnc" TEXT, "secretKeyEnc" TEXT,
    "webhookSecretEnc" TEXT, "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CourierCredentialSet_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CourierCredentialSet_tenant_id_courier_label_key"
  ON "CourierCredentialSet"("tenant_id", "courier", "label");

CREATE TABLE "CourierChannelAssignment" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "courier" TEXT NOT NULL,
    "accountId" TEXT NOT NULL, "channelKind" TEXT NOT NULL,
    "channelRefId" TEXT NOT NULL, "channelName" TEXT,
    "separateStoreShopId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CourierChannelAssignment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CourierChannelAssignment_channelKind_check" CHECK (
      "channelKind" IN ('website', 'showroom', 'call_center', 'messaging'))
);
CREATE UNIQUE INDEX "CourierChannelAssignment_tenant_id_courier_channelKind_channelRefId_key"
  ON "CourierChannelAssignment"("tenant_id", "courier", "channelKind", "channelRefId");

CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TYPE "DispatchStatus" AS ENUM (
  'DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_RIDER',
  'PICKUP_FAILED','ASSIGNED_TO_HUB','HOLD','DELIVERED','PARTIAL',
  'RETURN_PENDING','RETURNED','CANCELLED');
CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TYPE "ReturnStatus" AS ENUM (
  'REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED');
CREATE TYPE "StoreKind" AS ENUM ('NATIVE','WOOCOMMERCE','SHOPIFY','CUSTOM');
CREATE TYPE "WarehouseType" AS ENUM ('main','showroom','storage');

CREATE TABLE "OrderStatus" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL,
    "color" TEXT NOT NULL DEFAULT '#6B7280',
    "nextStatuses" JSONB DEFAULT '[]'::jsonb,
    "isInitial" BOOLEAN NOT NULL DEFAULT false,
    "isFinal" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderStatus_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OrderStatus_tenant_id_name_key"
  ON "OrderStatus"("tenant_id", "name");

CREATE TABLE "Order" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "displayId" TEXT NOT NULL,
    "kind" "OrderKind" NOT NULL DEFAULT 'SALE',
    "exchangeOfOrderId" TEXT,
    "customerId" TEXT, "statusId" TEXT NOT NULL,
    "shippingAddress" JSONB DEFAULT '{}'::jsonb,
    "courierService" "CourierService",
    "courierConsignmentId" TEXT, "courierTrackingCode" TEXT,
    "courierStatus" TEXT,
    "timeline" JSONB DEFAULT '[]'::jsonb,
    "guestPhone" TEXT, "customerPhone" TEXT,
    "trashedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Dispatch" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "orderId" TEXT,
    "courier" "CourierService" NOT NULL,
    "consignmentId" TEXT, "trackingCode" TEXT,
    "status" "DispatchStatus" NOT NULL DEFAULT 'DISPATCHED',
    "courierStatus" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Dispatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Dispatch_tenant_id_courier_consignmentId_key"
  ON "Dispatch"("tenant_id", "courier", "consignmentId");

CREATE TABLE "Return" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "orderId" TEXT NOT NULL,
    "status" "ReturnStatus" NOT NULL DEFAULT 'REQUESTED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Return_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Store" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "kind" "StoreKind" NOT NULL, "name" TEXT NOT NULL,
    "domainNormalised" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Store_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Warehouse" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
    "type" "WarehouseType" NOT NULL DEFAULT 'main',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Warehouse_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SalesChannelEntity" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "channel" TEXT NOT NULL, "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SalesChannelEntity_pkey" PRIMARY KEY ("id")
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'WebhookAttempt','CourierReportCache','SystemSetting',
    'CourierChannelAssignment','CourierCredentialSet',
    'Order','OrderStatus','Dispatch','Return',
    'Store','Warehouse','SalesChannelEntity'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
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
let oldPool: Pool;
let repo: CourierManagerDrizzleRepository;

function serviceConfig(connectionString: string): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-courier-manager',
  };
}

type SeedRow = Record<string, unknown>;

async function seed(
  tenantId: string,
  table: string,
  rows: SeedRow[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

/** Old-shape read: GUC set tx-locally, NO tenant predicate (Prisma+RLS). */
async function oldQuery(
  tenantId: string,
  sql: string,
  params: unknown[],
): Promise<Record<string, unknown>[]> {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      tenantId,
    ]);
    const res = await client.query(sql, params as never[]);
    await client.query('COMMIT');
    return res.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const T = (d: string) => `${d}T10:00:00.000Z`;
const J = (v: unknown) => JSON.stringify(v);

async function seedAll(): Promise<void> {
  // Attempts: receivedAt tie att-a-002/003, Bangla message, nulls,
  // same courier+idempotencyKey in B (unique is tenant-scoped).
  await seed(TENANT_A, 'WebhookAttempt', [
    { id: 'att-a-001', courier: 'pathao', receivedAt: T('2026-02-01'), completedAt: T('2026-02-01'), durationMs: 42, method: 'POST', path: '/webhooks/courier/pathao', responseStatus: 200, outcome: 'SUCCESS', failureStage: null, correlationId: 'corr-1', sourceIp: '1.2.3.4', authResult: 'MATCHED', notificationType: 'delivery', consignmentId: 'CN-1', invoice: 'INV-1', courierEvent: 'delivered', message: null, isDuplicate: false, idempotencyKey: 'key-1' },
    { id: 'att-a-002', courier: 'pathao', receivedAt: T('2026-02-03'), completedAt: null, durationMs: null, method: 'POST', path: '/webhooks/courier/pathao', responseStatus: 401, outcome: 'AUTH_FAILED', failureStage: 'AUTH', correlationId: 'corr-2', sourceIp: null, authResult: 'MISMATCH', notificationType: null, consignmentId: null, invoice: null, courierEvent: null, message: 'স্বাক্ষর মেলেনি', isDuplicate: false, idempotencyKey: null },
    { id: 'att-a-003', courier: 'pathao', receivedAt: T('2026-02-03'), completedAt: T('2026-02-03'), durationMs: 7, method: 'POST', path: '/webhooks/courier/pathao', responseStatus: 200, outcome: 'SUCCESS', failureStage: null, correlationId: 'corr-3', sourceIp: '5.6.7.8', authResult: 'MATCHED', notificationType: null, consignmentId: 'CN-3', invoice: null, courierEvent: null, message: null, isDuplicate: true, idempotencyKey: null },
    { id: 'att-a-old', courier: 'redx', receivedAt: T('2025-01-01'), completedAt: null, durationMs: null, method: 'POST', path: '/webhooks/courier/redx', responseStatus: 200, outcome: 'SUCCESS', failureStage: null, correlationId: null, sourceIp: null, authResult: null, notificationType: null, consignmentId: null, invoice: null, courierEvent: null, message: null, isDuplicate: false, idempotencyKey: null },
  ]);
  await seed(TENANT_B, 'WebhookAttempt', [
    { id: 'att-b-001', courier: 'pathao', receivedAt: T('2026-02-04'), completedAt: null, durationMs: null, method: 'POST', path: '/webhooks/courier/pathao', responseStatus: 200, outcome: 'SUCCESS', failureStage: null, correlationId: 'corr-b', sourceIp: null, authResult: 'MATCHED', notificationType: null, consignmentId: 'CN-B', invoice: null, courierEvent: null, message: null, isDuplicate: false, idempotencyKey: 'key-1' },
  ]);

  await seed(TENANT_A, 'CourierReportCache', [
    { id: 'cache-a-1', courier: 'redx', phone: '01712345678', report: J({ success: 8, cancel: 2, total: 10, successRatio: 0.8, source: 'actual', schemaVersion: 3 }), courierStatus: 'fresh', fetchedAt: T('2026-02-02'), expiresAt: T('2026-02-07'), createdAt: T('2026-02-02'), updatedAt: T('2026-02-02') },
    { id: 'cache-a-2', courier: 'steadfast', phone: '01712345678', report: J({ success: 20, cancel: 5, total: 25, successRatio: 0.8, source: 'actual', schemaVersion: 3 }), courierStatus: null, fetchedAt: T('2026-02-02'), expiresAt: T('2026-02-07'), createdAt: T('2026-02-02'), updatedAt: T('2026-02-02') },
    { id: 'cache-a-3', courier: 'pathao', phone: '01712345678', report: J({ success: 90, cancel: 10, total: 100, successRatio: 0.9, source: 'normalized', schemaVersion: 3 }), courierStatus: 'fresh', fetchedAt: T('2026-02-02'), expiresAt: T('2026-02-07'), createdAt: T('2026-02-02'), updatedAt: T('2026-02-02') },
  ]);
  await seed(TENANT_B, 'CourierReportCache', [
    { id: 'cache-b-1', courier: 'redx', phone: '01712345678', report: J({ success: 1, cancel: 9, total: 10, successRatio: 0.1, source: 'actual', schemaVersion: 3 }), courierStatus: 'fresh', fetchedAt: T('2026-02-02'), expiresAt: T('2026-02-07'), createdAt: T('2026-02-02'), updatedAt: T('2026-02-02') },
  ]);

  await seed(TENANT_A, 'SystemSetting', [
    { key: 'default_office_note', value: 'ডেলিভারির আগে কল করুন', updatedAt: T('2026-02-01') },
    { key: 'pathao_rating_calibration', value: '{"excellent":95}', updatedAt: T('2026-02-01') },
  ]);
  await seed(TENANT_B, 'SystemSetting', [
    { key: 'default_office_note', value: 'B note', updatedAt: T('2026-02-01') },
  ]);

  await seed(TENANT_A, 'CourierCredentialSet', [
    { id: 'acc-a-1', courier: 'pathao', label: 'Main', enabled: true, mode: 'production', credentialsEnc: 'ENC-A', apiKeyEnc: null, secretKeyEnc: null, webhookSecretEnc: null, isDefault: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'acc-a-2', courier: 'pathao', label: 'Disabled', enabled: false, mode: 'production', credentialsEnc: 'ENC-A2', apiKeyEnc: null, secretKeyEnc: null, webhookSecretEnc: null, isDefault: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'acc-a-3', courier: 'redx', label: 'RedX Main', enabled: true, mode: 'production', credentialsEnc: 'ENC-A3', apiKeyEnc: null, secretKeyEnc: null, webhookSecretEnc: null, isDefault: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
  ]);
  await seed(TENANT_B, 'CourierCredentialSet', [
    { id: 'acc-b-1', courier: 'pathao', label: 'Main', enabled: true, mode: 'production', credentialsEnc: 'ENC-B', apiKeyEnc: null, secretKeyEnc: null, webhookSecretEnc: null, isDefault: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);

  await seed(TENANT_A, 'CourierChannelAssignment', [
    { id: 'asg-a-1', courier: 'pathao', accountId: 'acc-a-1', channelKind: 'website', channelRefId: 'native', channelName: null, separateStoreShopId: null, createdAt: T('2026-01-10'), updatedAt: T('2026-01-10') },
    { id: 'asg-a-2', courier: 'redx', accountId: 'acc-a-3', channelKind: 'showroom', channelRefId: 'wh-1', channelName: 'ঢাকা শোরুম', separateStoreShopId: 'shop-9', createdAt: T('2026-01-11'), updatedAt: T('2026-01-11') },
  ]);
  await seed(TENANT_B, 'CourierChannelAssignment', [
    { id: 'asg-b-1', courier: 'pathao', accountId: 'acc-b-1', channelKind: 'website', channelRefId: 'native', channelName: null, separateStoreShopId: null, createdAt: T('2026-01-10'), updatedAt: T('2026-01-10') },
  ]);

  // Packet11-C: same displayId/consignment in both tenants,
  // trashed + exchange + manual-dispatch shapes.
  for (const [tenant, tag] of [[TENANT_A, 'a'], [TENANT_B, 'b']] as const) {
    await seed(tenant, 'OrderStatus', [
      { id: `st-${tag}-ship`, name: 'Shipping', createdAt: T('2026-01-01') },
      { id: `st-${tag}-del`, name: 'Delivered', createdAt: T('2026-01-01') },
      { id: `st-${tag}-conf`, name: 'Confirmed', createdAt: T('2026-01-01') },
    ]);
    await seed(tenant, 'Order', [
      { id: `ord-${tag}-1`, displayId: 'ORD-100', kind: 'SALE', exchangeOfOrderId: null, customerId: null, statusId: `st-${tag}-ship`, shippingAddress: J({ address: 'ঢাকা' }), courierService: 'pathao', courierConsignmentId: 'CN-100', courierTrackingCode: 'TC-100', courierStatus: 'in_transit', timeline: J([{ type: 'courier', status: 'DISPATCHED' }]), guestPhone: null, customerPhone: '01712345678', trashedAt: null, createdAt: T('2026-02-01'), updatedAt: T('2026-02-01') },
      { id: `ord-${tag}-trash`, displayId: 'ORD-TRASH', kind: 'SALE', exchangeOfOrderId: null, customerId: null, statusId: `st-${tag}-ship`, shippingAddress: J({}), courierService: 'pathao', courierConsignmentId: 'CN-TRASH', courierTrackingCode: null, courierStatus: null, timeline: J([]), guestPhone: null, customerPhone: null, trashedAt: T('2026-02-02'), createdAt: T('2026-02-01'), updatedAt: T('2026-02-02') },
      { id: `ord-${tag}-ex1`, displayId: 'Ex-1', kind: 'EXCHANGE', exchangeOfOrderId: `ord-${tag}-1`, customerId: null, statusId: `st-${tag}-conf`, shippingAddress: J({}), courierService: 'pathao', courierConsignmentId: null, courierTrackingCode: null, courierStatus: null, timeline: J([]), guestPhone: null, customerPhone: null, trashedAt: null, createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
      { id: `ord-${tag}-ex2`, displayId: 'Ex-2', kind: 'EXCHANGE', exchangeOfOrderId: `ord-${tag}-1`, customerId: null, statusId: `st-${tag}-del`, shippingAddress: J({}), courierService: 'pathao', courierConsignmentId: null, courierTrackingCode: null, courierStatus: null, timeline: J([]), guestPhone: null, customerPhone: null, trashedAt: null, createdAt: T('2026-02-04'), updatedAt: T('2026-02-04') },
    ]);
    await seed(tenant, 'Dispatch', [
      { id: `dsp-${tag}-1`, orderId: `ord-${tag}-1`, courier: 'pathao', consignmentId: 'CN-100', trackingCode: 'TC-100', status: 'IN_TRANSIT', courierStatus: 'order.in-transit', createdAt: T('2026-02-01'), updatedAt: T('2026-02-01') },
      { id: `dsp-${tag}-manual`, orderId: `ord-${tag}-1`, courier: 'steadfast', consignmentId: null, trackingCode: null, status: 'DISPATCHED', courierStatus: null, createdAt: T('2026-02-01'), updatedAt: T('2026-02-01') },
      { id: `dsp-${tag}-cancel`, orderId: `ord-${tag}-1`, courier: 'pathao', consignmentId: 'CN-CANCEL', trackingCode: null, status: 'CANCELLED', courierStatus: null, createdAt: T('2026-02-02'), updatedAt: T('2026-02-02') },
    ]);
    await seed(tenant, 'Return', [
      { id: `ret-${tag}-open`, orderId: `ord-${tag}-1`, status: 'IN_TRANSIT', createdAt: T('2026-02-05'), updatedAt: T('2026-02-05') },
    ]);
    await seed(tenant, 'Store', [
      { id: `store-${tag}-native`, kind: 'NATIVE', name: 'Native', domainNormalised: null, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
      { id: `store-${tag}-woo`, kind: 'WOOCOMMERCE', name: 'Woo', domainNormalised: 'woo.example', createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    ]);
    await seed(tenant, 'Warehouse', [
      { id: `wh-${tag}-1`, name: 'ঢাকা শোরুম', slug: `dhaka-${tag}`, type: 'showroom', isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
      { id: `wh-${tag}-main`, name: 'Main', slug: `main-${tag}`, type: 'main', isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    ]);
    await seed(tenant, 'SalesChannelEntity', [
      { id: `en-${tag}-1`, channel: 'MESSAGING', name: 'Page', isActive: true, sortOrder: 1, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
      { id: `en-${tag}-2`, channel: 'PHONE_CALL', name: 'Call Center', isActive: true, sortOrder: 0, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
      { id: `en-${tag}-3`, channel: 'OTHER', name: 'Other', isActive: true, sortOrder: 0, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    ]);
  }
}


beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-courier-manager] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end();
  }
  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  repo = new CourierManagerDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('courier-manager golden equivalence', () => {
  it('recentAttempts A (tie id DESC) + outcome filter, zero-diff vs old-shape', async () => {
    const rows = await repo.recentAttempts(TENANT_A, 'pathao', undefined, 20);
    expect(rows.map((r) => r.id)).toEqual(['att-a-003', 'att-a-002', 'att-a-001']);
    const old = await oldQuery(
      TENANT_A,
      `SELECT id, ("receivedAt" AT TIME ZONE 'UTC') AS "receivedAt",
              ("completedAt" AT TIME ZONE 'UTC') AS "completedAt",
              "durationMs", "responseStatus", outcome, "failureStage",
              "correlationId", "notificationType", "consignmentId", invoice,
              "courierEvent", message, "isDuplicate", "idempotencyKey",
              "authResult"
       FROM "WebhookAttempt" WHERE courier = $1
       ORDER BY "receivedAt" DESC, id DESC LIMIT $2`,
      ['pathao', 20],
    );
    assertZeroDiff('recent A', old, rows);

    const failed = await repo.recentAttempts(TENANT_A, 'pathao', 'AUTH_FAILED', 20);
    expect(failed.map((r) => r.id)).toEqual(['att-a-002']);
    expect(failed[0].message).toBe('স্বাক্ষর মেলেনি');
  });

  it('attemptDetail A + cross-tenant id is null', async () => {
    const detail = await repo.attemptDetail(TENANT_A, 'att-a-001');
    expect(detail?.consignmentId).toBe('CN-1');
    expect(await repo.attemptDetail(TENANT_A, 'att-b-001')).toBeNull();
    expect(await repo.attemptDetail(TENANT_B, 'att-a-001')).toBeNull();
  });

  it('attemptSummaryRows A zero-diff vs old-shape triple', async () => {
    const rows = await repo.attemptSummaryRows(TENANT_A, 'pathao');
    const one = async (extra: string) =>
      (
        await oldQuery(
          TENANT_A,
          `SELECT ("receivedAt" AT TIME ZONE 'UTC') AS "receivedAt",
                  "responseStatus", outcome, message
           FROM "WebhookAttempt" WHERE courier = $1 ${extra}
           ORDER BY "receivedAt" DESC, id DESC LIMIT 1`,
          ['pathao'],
        )
      )[0];
    const received = await one('');
    const success = await one(`AND outcome = 'SUCCESS'`);
    const failure = await one(`AND outcome <> 'SUCCESS'`);
    assertZeroDiff('summary A', {
      lastReceived: { receivedAt: received.receivedAt, responseStatus: received.responseStatus },
      lastSuccess: { receivedAt: success.receivedAt },
      lastFailure: {
        receivedAt: failure.receivedAt, outcome: failure.outcome,
        message: failure.message, responseStatus: failure.responseStatus,
      },
    }, rows);
  });

  it('reportCache + smart-scale + systemSetting reads, tenant-isolated', async () => {
    const cache = await repo.reportCache(TENANT_A, 'redx', '01712345678');
    expect((cache?.report as { total: number }).total).toBe(10);
    const others = await repo.otherCourierReports(TENANT_A, '01712345678');
    expect(others.map((r) => (r.report as { total: number }).total)).toEqual([10, 25]);
    expect(await repo.systemSettingValue(TENANT_A, 'default_office_note')).toBe(
      'ডেলিভারির আগে কল করুন',
    );
    expect(await repo.systemSettingValue(TENANT_B, 'pathao_rating_calibration')).toBeNull();
  });

  it('listAssignments A/B isolated, zero-diff vs old-shape', async () => {
    const rows = await repo.listAssignments(TENANT_A, undefined);
    expect(rows.map((r) => r.id)).toEqual(['asg-a-1', 'asg-a-2']);
    const old = await oldQuery(
      TENANT_A,
      `SELECT id, courier, "accountId", "channelKind", "channelRefId",
              "channelName", "separateStoreShopId",
              ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
       FROM "CourierChannelAssignment"
       ORDER BY courier ASC, "channelKind" ASC, "createdAt" ASC, id ASC`,
      [],
    );
    assertZeroDiff('assignments A', old, rows);
    const b = await repo.listAssignments(TENANT_B, 'pathao');
    expect(b.map((r) => r.id)).toEqual(['asg-b-1']);
  });
});


describe('courier-manager golden packet11-C reads', () => {
  it('channel-option sources A zero-diff vs old-shape + B isolation', async () => {
    const stores = await repo.channelStores(TENANT_A);
    const oldStores = await oldQuery(
      TENANT_A,
      `SELECT id, kind, name, "domainNormalised" FROM "Store"
       ORDER BY "createdAt" ASC, id ASC`,
      [],
    );
    assertZeroDiff('channel stores A', oldStores, stores);
    expect((await repo.channelShowrooms(TENANT_A)).map((r) => r.id)).toEqual([
      'wh-a-1',
    ]);
    expect((await repo.channelEntities(TENANT_A)).map((r) => r.id)).toEqual([
      'en-a-2', 'en-a-1',
    ]);
    expect(await repo.accountLabels(TENANT_A, 'pathao')).toEqual([
      { id: 'acc-a-1', label: 'Main' },
      { id: 'acc-a-2', label: 'Disabled' },
    ]);
    expect((await repo.channelStores(TENANT_B)).map((r) => r.id)).toEqual([
      'store-b-native', 'store-b-woo',
    ]);
  });

  it('tracking order/cache + timeline, tenant-isolated', async () => {
    const order = await repo.trackingOrder(TENANT_A, 'ord-a-1');
    expect(order?.customerPhone).toBe('01712345678');
    expect(order?.dispatches.map((d) => d.consignmentId)).toEqual([
      'CN-CANCEL', null, 'CN-100',
    ]);
    expect(await repo.trackingOrder(TENANT_A, 'ord-b-1')).toBeNull();
    const cache = await repo.trackingCache(TENANT_A, 'redx', '01712345678');
    expect(cache?.expiresAt.toISOString()).toBe('2026-02-07T10:00:00.000Z');
    const tl = await repo.orderTimeline(TENANT_A, 'ord-a-1', false);
    expect(tl?.timeline).toEqual([{ type: 'courier', status: 'DISPATCHED' }]);
    expect(await repo.orderTimeline(TENANT_A, 'ord-a-trash', true)).toBeNull();
    expect(await repo.orderTimeline(TENANT_A, 'ord-a-trash', false)).not.toBeNull();
  });

  it('order resolution shapes zero-diff + trashed/courier filters', async () => {
    const byDisplay = await repo.orderByDisplayId(TENANT_A, 'ORD-100', {
      trashedNull: true,
      courierService: 'pathao',
    });
    const old = await oldQuery(
      TENANT_A,
      `SELECT id, "courierStatus", "courierTrackingCode",
              "courierConsignmentId",
              ("trashedAt" AT TIME ZONE 'UTC') AS "trashedAt"
       FROM "Order" WHERE "displayId" = $1
         AND "courierService" = 'pathao' AND "trashedAt" IS NULL
       ORDER BY id ASC LIMIT 1`,
      ['ORD-100'],
    );
    assertZeroDiff('order by display A', old[0], byDisplay);
    // Same displayId in B resolves to B row only.
    expect(
      (await repo.orderByDisplayId(TENANT_B, 'ORD-100', { trashedNull: true }))
        ?.id,
    ).toBe('ord-b-1');
    expect(
      await repo.orderByConsignmentId(TENANT_A, 'CN-TRASH', true),
    ).toBeNull();
    expect(
      (await repo.orderByConsignmentId(TENANT_A, 'CN-TRASH', false))?.id,
    ).toBe('ord-a-trash');
    expect(
      (await repo.orderByTrackingCode(TENANT_A, 'TC-100', 'pathao'))?.id,
    ).toBe('ord-a-1');
    expect(
      (await repo.orderShippingAddress(TENANT_A, 'ord-a-1'))?.shippingAddress,
    ).toEqual({ address: 'ঢাকা' });
  });

  it('dispatch probes/count/exchanges/status/return, isolated', async () => {
    expect(await repo.dispatchOrderId(TENANT_A, 'pathao', 'CN-100')).toEqual({
      orderId: 'ord-a-1',
    });
    expect(
      (await repo.dispatchByConsignment(TENANT_A, 'pathao', 'CN-100'))?.status,
    ).toBe('IN_TRANSIT');
    expect(
      await repo.dispatchByOrderConsignment(
        TENANT_A, 'ord-a-1', 'pathao', 'CN-100',
      ),
    ).toEqual({ id: 'dsp-a-1', status: 'IN_TRANSIT' });
    expect(
      (await repo.oldestDispatchForOrder(TENANT_A, 'ord-a-1', 'pathao'))?.id,
    ).toBe('dsp-a-1');
    expect(
      (await repo.manualDispatchForOrder(TENANT_A, 'ord-a-1', 'steadfast'))
        ?.id,
    ).toBe('dsp-a-manual');
    expect(await repo.hasProgressDispatch(TENANT_A, 'ord-a-1')).toBe(true);
    expect(await repo.hasProgressDispatch(TENANT_A, 'ord-a-ex1')).toBe(false);
    expect(
      await repo.dispatchCountWithConsignment(TENANT_A, 'ord-a-1', 'pathao'),
    ).toBe(2);
    expect(
      (await repo.liveDispatchesForOrders(TENANT_A, 'pathao', ['ord-a-1']))
        .map((r) => r.status),
    ).toEqual(['IN_TRANSIT']);
    expect(await repo.liveDispatchesForOrders(TENANT_A, 'pathao', [])).toEqual(
      [],
    );
    // Delivered exchange excluded; Confirmed exchange remains.
    expect(
      (await repo.exchangeOrders(TENANT_A, 'ord-a-1')).map((r) => r.id),
    ).toEqual(['ord-a-ex1']);
    expect(await repo.orderWithStatusName(TENANT_A, 'ord-a-1')).toEqual({
      id: 'ord-a-1',
      trashedAt: null,
      status: { name: 'Shipping' },
    });
    expect(await repo.orderWithStatusName(TENANT_A, 'ord-b-1')).toBeNull();
    expect(
      (await repo.orderStatusByName(TENANT_A, 'Delivered'))?.id,
    ).toBe('st-a-del');
    expect((await repo.openReturnForOrder(TENANT_A, 'ord-a-1'))?.id).toBe(
      'ret-a-open',
    );
    expect(await repo.openReturnForOrder(TENANT_B, 'ord-a-1')).toBeNull();
  });
});

describe('courier-manager golden writes', () => {
  it('startAttempt + replayed idempotency key -> P2002; same key other tenant ok', async () => {
    const first = await repo.startAttempt(
      TENANT_A, 'redx', '/webhooks/courier/redx', 'corr-x', '9.9.9.9', 'key-x',
    );
    expect(first.id).toBeTruthy();
    expect(first.receivedAt).toBeInstanceOf(Date);
    await expect(
      repo.startAttempt(TENANT_A, 'redx', '/webhooks/courier/redx', 'corr-y', undefined, 'key-x'),
    ).rejects.toMatchObject({ code: 'P2002' });
    const other = await repo.startAttempt(
      TENANT_B, 'redx', '/webhooks/courier/redx', 'corr-z', undefined, 'key-x',
    );
    expect(other.id).not.toBe(first.id);

    await repo.completeAttempt(TENANT_A, first.id, {
      responseStatus: 200, outcome: 'SUCCESS', authResult: 'MATCHED',
      isDuplicate: false, completedAt: new Date('2026-02-05T10:00:00.000Z'),
      durationMs: 33,
    });
    const detail = await repo.attemptDetail(TENANT_A, first.id);
    expect(detail?.outcome).toBe('SUCCESS');
    expect(detail?.durationMs).toBe(33);
    await expect(
      repo.completeAttempt(TENANT_B, first.id, {
        outcome: 'SUCCESS', isDuplicate: false, completedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('logAttempt + cleanup deletes only own-tenant old rows', async () => {
    const id = await repo.logAttempt(TENANT_A, {
      courier: 'carrybee', method: 'POST', path: '/webhooks/courier/carrybee',
      responseStatus: 200, outcome: 'SUCCESS', isDuplicate: false,
      completedAt: new Date(),
    });
    expect((await repo.attemptDetail(TENANT_A, id))?.courier).toBe('carrybee');
    const deleted = await repo.deleteAttemptsBefore(
      TENANT_A, new Date('2026-01-01T00:00:00.000Z'),
    );
    expect(deleted).toBe(1); // att-a-old only
    expect(await repo.attemptDetail(TENANT_A, 'att-a-old')).toBeNull();
    expect(await repo.attemptDetail(TENANT_B, 'att-b-001')).not.toBeNull();
  });

  it('upsertReportCache insert+update; upsertSystemSetting insert+update', async () => {
    await repo.upsertReportCache(
      TENANT_A, 'carrybee', '01712345678',
      { success: 3, cancel: 1, total: 4, successRatio: 0.75, source: 'actual', schemaVersion: 3 },
      'fresh', new Date('2026-02-06T10:00:00.000Z'), new Date('2026-02-11T10:00:00.000Z'),
    );
    await repo.upsertReportCache(
      TENANT_A, 'carrybee', '01712345678',
      { success: 4, cancel: 1, total: 5, successRatio: 0.8, source: 'actual', schemaVersion: 3 },
      'stale', new Date('2026-02-07T10:00:00.000Z'), new Date('2026-02-12T10:00:00.000Z'),
    );
    const cache = await repo.reportCache(TENANT_A, 'carrybee', '01712345678');
    expect((cache?.report as { total: number }).total).toBe(5);
    expect(cache?.courierStatus).toBe('stale');
    expect(cache?.fetchedAt.toISOString()).toBe('2026-02-07T10:00:00.000Z');

    await repo.upsertSystemSetting(TENANT_A, 'default_office_note', 'নতুন নোট');
    expect(await repo.systemSettingValue(TENANT_A, 'default_office_note')).toBe('নতুন নোট');
    expect(await repo.systemSettingValue(TENANT_B, 'default_office_note')).toBe('B note');
  });

  it('assignment create/conflict/replace/update/delete + assert parity', async () => {
    const created = await repo.createAssignment(
      TENANT_A,
      {
        courier: 'pathao', accountId: 'acc-a-1', channelKind: 'messaging',
        channelRefId: 'page-1', channelName: 'Page', separateStoreShopId: () => null,
      },
      false,
    );
    expect(created.channelRefId).toBe('page-1');

    await expect(
      repo.createAssignment(
        TENANT_A,
        {
          courier: 'pathao', accountId: 'acc-a-1', channelKind: 'messaging',
          channelRefId: 'page-1', channelName: null, separateStoreShopId: () => null,
        },
        false,
      ),
    ).rejects.toThrow(/already assigned for pathao/);

    const replaced = await repo.createAssignment(
      TENANT_A,
      {
        courier: 'pathao', accountId: 'acc-a-1', channelKind: 'messaging',
        channelRefId: 'page-1', channelName: 'Page 2', separateStoreShopId: () => 'shop-1',
      },
      true,
    );
    expect(replaced.id).toBe(created.id);
    expect(replaced.channelName).toBe('Page 2');

    // Disabled account, wrong-courier account, other-tenant account.
    await expect(
      repo.createAssignment(
        TENANT_A,
        {
          courier: 'pathao', accountId: 'acc-a-2', channelKind: 'website',
          channelRefId: 'store-2', channelName: null, separateStoreShopId: () => null,
        },
        false,
      ),
    ).rejects.toThrow(/is disabled/);
    await expect(
      repo.createAssignment(
        TENANT_A,
        {
          courier: 'pathao', accountId: 'acc-a-3', channelKind: 'website',
          channelRefId: 'store-2', channelName: null, separateStoreShopId: () => null,
        },
        false,
      ),
    ).rejects.toThrow(/belongs to redx, not pathao/);
    await expect(
      repo.createAssignment(
        TENANT_A,
        {
          courier: 'pathao', accountId: 'acc-b-1', channelKind: 'website',
          channelRefId: 'store-2', channelName: null, separateStoreShopId: () => null,
        },
        false,
      ),
    ).rejects.toThrow('Courier account not found');

    const updated = await repo.updateAssignment(TENANT_A, created.id, () => ({
      channelName: 'Renamed',
    }));
    expect(updated.channelName).toBe('Renamed');
    expect(updated.separateStoreShopId).toBe('shop-1');

    await expect(repo.deleteAssignment(TENANT_B, created.id)).rejects.toThrow(
      'Channel assignment not found',
    );
    await expect(repo.deleteAssignment(TENANT_A, created.id)).resolves.toEqual({
      deleted: true,
    });
  });

  it('catalog: RLS forced + policy on all tables; no-GUC raw read sees 0', async () => {
    const rows = await oldQuery(
      TENANT_A,
      `SELECT tablename FROM pg_policies
       WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
      [TENANT_TABLES],
    );
    expect(rows).toHaveLength(TENANT_TABLES.length);

    const client = await oldPool.connect();
    try {
      const res = await client.query(
        'SELECT count(*)::text AS n FROM "WebhookAttempt"',
      );
      expect(res.rows[0].n).toBe('0');
    } finally {
      client.release();
    }
  });
});
