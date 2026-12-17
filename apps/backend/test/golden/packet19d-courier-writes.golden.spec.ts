import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { CourierManagerDrizzleRepository } from '../../src/courier-manager/courier-manager-drizzle.repository';
import { CourierSettlementDrizzleRepository } from '../../src/courier-settlement/courier-settlement-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet19-D (DEC-22):
 * 'courier-settlement.writes' + 'courier-manager.writes' safe
 * non-money cluster. Flags OFF; repositories exercised directly.
 * Old path: REAL PrismaClient per tenant (RLS GUC via pool
 * options) replicating the exact service statements. PINNED
 * (not exercised): settlement money posting/import/finalize/
 * adjustments/accounting, dispatch exactly-once/status writes,
 * credentials/secrets. Schema mirrors prisma/schema.prisma for
 * touched tables; Order/Dispatch carry only consumed columns.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'CourierSettlementInvoice', 'CourierSettlementRow',
  'CourierSettlementException', 'CourierSettlementActivity',
  'CourierSettlementColumnAlias', 'CourierSettlementFinanceRule',
  'CourierSettlementFinanceRuleVersion', 'Order', 'Dispatch',
  'CourierReportCache',
];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;

const SCHEMA_SQL = `
CREATE TYPE "CourierSettlementInvoiceState" AS ENUM ('UPLOADED','ANALYZED','MAPPING_REQUIRED','IMPORTING','READY_FOR_REVIEW','REVIEW_REQUIRED','ISSUE_FOUND','FINALIZING','FINALIZED_PENDING_ACCOUNTING','ACCOUNTING_POSTED','ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED','ACCOUNTING_FAILED','ADJUSTED','RECONCILED','DISCARDED','SUPERSEDED_BY_REVISION');
CREATE TYPE "CourierSettlementAccountingStatus" AS ENUM ('PENDING','POSTED','SKIPPED_ACCOUNTING_DISABLED','FAILED');
CREATE TYPE "CourierSettlementRowClass" AS ENUM ('DATA','SUMMARY','FOOTER','UNKNOWN');
CREATE TYPE "CourierSettlementRowKind" AS ENUM ('DELIVERY','RETURN','FEE_ONLY','BILLING_ONLY','ADJUSTMENT','SUMMARY','FOOTER','UNKNOWN');
CREATE TYPE "CourierSettlementActivityAction" AS ENUM ('IMPORTED','MAPPED','MATCHED','FINALIZED','SNAPSHOT_TAKEN','POSTED_ACCOUNTING','ACCOUNTING_REPAIRED','ADJUSTED','REVISED','REVISION_LINKED','SUPERSEDED_BY_REVISION','EFFECTIVE_STATE_CHANGED','ACKNOWLEDGED','DISCARDED');
CREATE TYPE "CourierSettlementAliasOrigin" AS ENUM ('SYSTEM','LEARNED','MANUAL');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "Order" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "displayId" TEXT,
  "courierConsignmentId" TEXT, "courierTrackingCode" TEXT,
  "timeline" JSONB DEFAULT '[]', ${STAMPS},
  CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Dispatch" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "orderId" TEXT, "courier" TEXT,
  "consignmentId" TEXT, "trackingCode" TEXT, "credentialSetId" TEXT,
  ${STAMPS}, CONSTRAINT "Dispatch_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "CourierReportCache" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "courier" TEXT NOT NULL,
  "phone" TEXT NOT NULL, "report" JSONB NOT NULL, "courierStatus" TEXT,
  "fetchedAt" TIMESTAMP(3) NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL,
  ${STAMPS}, CONSTRAINT "CourierReportCache_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CourierReportCache_tenant_id_courier_phone_key"
  ON "CourierReportCache"("tenant_id","courier","phone");
CREATE TABLE "CourierSettlementInvoice" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "displayId" TEXT NOT NULL,
  "courier" TEXT NOT NULL, "provider" TEXT, "credentialSetId" TEXT,
  "invoiceNo" TEXT, "invoiceDate" TIMESTAMP(3) NOT NULL,
  "rowCount" INTEGER NOT NULL DEFAULT 0, "fileStorageId" TEXT,
  "fileOriginalName" TEXT, "fileSha256" TEXT, "fileMime" TEXT,
  "fileSize" INTEGER, "rawTotals" JSONB, "sourceHeaders" JSONB,
  "effectiveTotals" JSONB, "isRevision" BOOLEAN NOT NULL DEFAULT false,
  "revisionOfId" TEXT, "supersedesInvoiceId" TEXT,
  "state" "CourierSettlementInvoiceState" NOT NULL DEFAULT 'UPLOADED',
  "importProgress" INTEGER NOT NULL DEFAULT 0, "importStage" TEXT,
  "finalizingToken" TEXT, "finalizingStartedAt" TIMESTAMP(3),
  "finalizedAt" TIMESTAMP(3), "finalizedBy" TEXT, "journalEntryId" TEXT,
  "accountingStatus" "CourierSettlementAccountingStatus" NOT NULL DEFAULT 'PENDING',
  "accountingError" TEXT, "accountingAttemptedAt" TIMESTAMP(3),
  "accountingAttemptedBy" TEXT, "version" INTEGER NOT NULL DEFAULT 1,
  ${STAMPS}, CONSTRAINT "CourierSettlementInvoice_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CourierSettlementInvoice_tenant_id_displayId_key"
  ON "CourierSettlementInvoice"("tenant_id","displayId");
CREATE UNIQUE INDEX "CourierSettlementInvoice_journalEntryId_key"
  ON "CourierSettlementInvoice"("journalEntryId");
CREATE TABLE "CourierSettlementRow" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "invoiceId" TEXT NOT NULL,
  "rowNumber" INTEGER NOT NULL,
  "rowClass" "CourierSettlementRowClass" NOT NULL,
  "rowKind" "CourierSettlementRowKind" NOT NULL,
  "consignmentId" TEXT, "orderId" TEXT, "dispatchId" TEXT,
  "credentialSetId" TEXT, "identifier" TEXT,
  "declaredCollected" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "declaredCharges" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "declaredNet" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "declaredResidual" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "effectiveCollected" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "effectiveCharges" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "effectiveNet" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "effectiveResidual" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "matchMethod" TEXT NOT NULL, "matchedAt" TIMESTAMP(3),
  "matchContext" JSONB, "rawJson" JSONB, "normalized" JSONB,
  "hasAdjustment" BOOLEAN NOT NULL DEFAULT false,
  "reviewState" TEXT NOT NULL DEFAULT 'green',
  "supersededByRowId" TEXT, "supersededByInvoiceId" TEXT,
  "supersededAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "CourierSettlementRow_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CourierSettlementRow_invoiceId_fkey" FOREIGN KEY ("invoiceId")
    REFERENCES "CourierSettlementInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CourierSettlementRow_orderId_fkey" FOREIGN KEY ("orderId")
    REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CourierSettlementRow_invoiceId_rowNumber_key"
  ON "CourierSettlementRow"("invoiceId","rowNumber");
CREATE TABLE "CourierSettlementException" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "invoiceId" TEXT NOT NULL,
  "rowId" TEXT, "orderId" TEXT, "dispatchId" TEXT, "ruleId" TEXT NOT NULL,
  "severity" TEXT NOT NULL DEFAULT 'yellow',
  "status" TEXT NOT NULL DEFAULT 'open',
  "blocked" BOOLEAN NOT NULL DEFAULT false, "message" TEXT,
  "context" JSONB, "resolvedAt" TIMESTAMP(3), "resolvedBy" TEXT,
  ${STAMPS}, CONSTRAINT "CourierSettlementException_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CourierSettlementException_invoiceId_fkey" FOREIGN KEY ("invoiceId")
    REFERENCES "CourierSettlementInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CourierSettlementException_rowId_fkey" FOREIGN KEY ("rowId")
    REFERENCES "CourierSettlementRow"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CourierSettlementException_orderId_fkey" FOREIGN KEY ("orderId")
    REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE TABLE "CourierSettlementActivity" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "invoiceId" TEXT NOT NULL,
  "action" "CourierSettlementActivityAction" NOT NULL, "actor" TEXT,
  "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "detail" JSONB, "dedupeKey" TEXT,
  CONSTRAINT "CourierSettlementActivity_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CourierSettlementActivity_invoiceId_fkey" FOREIGN KEY ("invoiceId")
    REFERENCES "CourierSettlementInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CourierSettlementActivity_invoiceId_action_dedupeKey_key"
  ON "CourierSettlementActivity"("invoiceId","action","dedupeKey");
CREATE TABLE "CourierSettlementColumnAlias" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "courier" TEXT NOT NULL,
  "sourceHeader" TEXT NOT NULL, "normalizedHeader" TEXT NOT NULL,
  "field" TEXT NOT NULL, "confidence" DECIMAL(5,2) NOT NULL DEFAULT 0.0,
  "origin" "CourierSettlementAliasOrigin" NOT NULL DEFAULT 'LEARNED',
  "ambiguityCount" INTEGER NOT NULL DEFAULT 0,
  "active" BOOLEAN NOT NULL DEFAULT false, "createdBy" TEXT,
  "lastUsedAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "CourierSettlementColumnAlias_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CourierSettlementColumnAlias_tenant_id_courier_sourceHeader_key"
  ON "CourierSettlementColumnAlias"("tenant_id","courier","sourceHeader");
CREATE TABLE "CourierSettlementFinanceRule" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "courier" TEXT NOT NULL, "format" TEXT,
  "netRule" TEXT NOT NULL, "chargeComponents" JSONB NOT NULL,
  "residualThreshold" DECIMAL(12,2) NOT NULL DEFAULT 100.0,
  "tolerance" DECIMAL(12,2) NOT NULL DEFAULT 1.0,
  "identifierOrder" JSONB NOT NULL,
  "isPrecedence" INTEGER NOT NULL DEFAULT 0,
  "version" INTEGER NOT NULL DEFAULT 1, "note" TEXT,
  "approved" BOOLEAN NOT NULL DEFAULT false, "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "CourierSettlementFinanceRule_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CourierSettlementFinanceRule_tenant_id_courier_format_key"
  ON "CourierSettlementFinanceRule"("tenant_id","courier","format");
CREATE TABLE "CourierSettlementFinanceRuleVersion" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "ruleId" TEXT NOT NULL,
  "version" INTEGER NOT NULL, "snapshot" JSONB NOT NULL,
  "approvedById" TEXT, "approvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CourierSettlementFinanceRuleVersion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CourierSettlementFinanceRuleVersion_ruleId_fkey" FOREIGN KEY ("ruleId")
    REFERENCES "CourierSettlementFinanceRule"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CourierSettlementFinanceRuleVersion_ruleId_version_key"
  ON "CourierSettlementFinanceRuleVersion"("ruleId","version");
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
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
let settle: CourierSettlementDrizzleRepository;
let manager: CourierManagerDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const W = '2026-11-30 10:00:00';
const VOLATILE = new Set([
  'tenantId', 'id', 'createdAt', 'updatedAt', 'timestamp', 'lastUsedAt',
  'resolvedAt', 'matchedAt', 'approvedAt',
]);

function normalized(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalized);
  if (value !== null && typeof value === 'object') {
    if ((value as object).constructor?.name === 'Decimal') {
      return `dec:${(value as { toString(): string }).toString()}`;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (VOLATILE.has(k)) continue;
      out[k] = normalized(v);
    }
    return out;
  }
  if (typeof value === 'string') return value.replace(/-[ab]\b/g, '-X');
  return value;
}
const codeOf = (err: unknown) => (err as { code?: string })?.code;

async function seed(
  tenantId: string, table: string, rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) => row[c]),
      );
    }
  });
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet19d] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end().catch(() => undefined);
  }
  const config: DatabaseConfig = {
    enabled: true, connectionString: golden.appUrl, poolMax: 4,
    idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet19d',
  };
  db = new DatabaseService({ config });
  settle = new CourierSettlementDrizzleRepository(db);
  manager = new CourierManagerDrizzleRepository(db);

  for (const [tenant, s] of [[TENANT_A, 'a'], [TENANT_B, 'b']] as const) {
    await seed(tenant, 'Order', [
      { id: `ord-${s}`, displayId: 'ORD-1001', courierConsignmentId: 'CN-1',
        courierTrackingCode: 'TRK-1',
        timeline: JSON.stringify([{ type: 'created' }]),
        createdAt: W, updatedAt: W },
    ]);
    await seed(tenant, 'Dispatch', [
      { id: `dsp-${s}`, orderId: `ord-${s}`, courier: 'pathao',
        consignmentId: 'CN-1', trackingCode: 'TRK-1',
        credentialSetId: 'cred-1', createdAt: W, updatedAt: W },
    ]);
    await seed(tenant, 'CourierSettlementInvoice', [
      { id: `inv-${s}`, displayId: `SET-${s}`, courier: 'pathao',
        provider: 'pathao', invoiceDate: W, state: 'ISSUE_FOUND',
        createdAt: W, updatedAt: W },
    ]);
    await seed(tenant, 'CourierSettlementRow', [
      { id: `row-${s}`, invoiceId: `inv-${s}`, rowNumber: 1,
        rowClass: 'DATA', rowKind: 'DELIVERY', consignmentId: 'CN-1',
        identifier: 'CN-1', declaredCollected: '1000.00',
        declaredCharges: '60.00', declaredNet: '940.00',
        effectiveCollected: '1000.00', effectiveCharges: '60.00',
        effectiveNet: '940.00', matchMethod: 'NONE',
        normalized: JSON.stringify({ displayId: 'ORD-1001' }),
        createdAt: W, updatedAt: W },
    ]);
    await seed(tenant, 'CourierSettlementException', [
      { id: `ex-stale-${s}`, invoiceId: `inv-${s}`, rowId: `row-${s}`,
        ruleId: 'STALE', severity: 'yellow', status: 'acknowledged',
        blocked: false, message: 'old', context: '{}',
        createdAt: W, updatedAt: W },
      { id: `ex-prior-${s}`, invoiceId: `inv-${s}`, rowId: `row-${s}`,
        ruleId: 'NO_MATCH', severity: 'yellow', status: 'open',
        blocked: false, message: 'no match', context: '{}',
        createdAt: W, updatedAt: W },
      { id: `ex-red-${s}`, invoiceId: `inv-${s}`, rowId: null,
        ruleId: 'RED1', severity: 'red', status: 'open', blocked: true,
        message: 'red', context: '{}', createdAt: W, updatedAt: W },
    ]);
    await seed(tenant, 'CourierSettlementColumnAlias', [
      { id: `alias-rival-${s}`, courier: 'pathao', sourceHeader: 'CN',
        normalizedHeader: 'cn', field: 'consignmentId', confidence: '1.00',
        origin: 'MANUAL', ambiguityCount: 0, active: true,
        createdBy: 'u1', createdAt: W, updatedAt: W },
    ]);
  }
  const pool = new Pool({
    connectionString: golden.appUrl,
    options: `-c app.tenant_id=${TENANT_A}`, max: 2,
  });
  pool.on('error', () => undefined);
  pools.push(pool);
  prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  for (const pool of pools) await pool.end().catch(() => undefined);
  await db?.onModuleDestroy();
  await golden?.stop();
});

describe('packet19d golden posture + isolation', () => {
  it('RLS forced + policy all tables; no-GUC sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const policies = await client.query(
        `SELECT tablename FROM pg_policies WHERE policyname='tenant_isolation'
         AND tablename = ANY($1::text[])`, [TABLES]);
      expect(policies.rows).toHaveLength(TABLES.length);
      const forced = await client.query(
        `SELECT relname FROM pg_class WHERE relforcerowsecurity
         AND relname = ANY($1::text[])`, [TABLES]);
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "CourierSettlementException"`);
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('cross-tenant: B cannot activate/ack A rows', async () => {
    await expect(settle.activateAlias(TENANT_B, 'alias-rival-a'))
      .rejects.toThrow('Mapping not found');
    await expect(
      settle.acknowledgeException(TENANT_B, 'inv-a', 'ex-prior-a', 'u1'),
    ).rejects.toThrow('Exception not found');
    await expect(
      manager.appendOrderTimeline(TENANT_B, 'ord-a', { type: 'x' }),
    ).rejects.toMatchObject({ code: 'P2025' });
  });
});

describe('packet19d settlement writes equivalence (Prisma A vs repo B)', () => {
  it('propose create (rival -> candidate 0.4) zero-diff', async () => {
    const oldRow = await prismaA.courierSettlementColumnAlias.create({
      data: {
        courier: 'pathao', sourceHeader: 'Consignment ID',
        normalizedHeader: 'consignment_id', field: 'consignmentId',
        confidence: 0.4, origin: 'MANUAL', active: false,
        ambiguityCount: 1, createdBy: 'u1',
      },
    });
    const { row, created } = await settle.proposeAlias(TENANT_B, {
      courier: 'pathao', sourceHeader: 'Consignment ID',
      normalizedHeader: 'consignment_id', field: 'consignmentId',
      fieldLabel: 'Consignment / tracking ID', actor: 'u1',
    });
    expect(created).toBe(true);
    assertZeroDiff('propose-create', normalized(oldRow), normalized(row));
  });

  it('propose alwaysUse vs rival -> Conflict both shapes', async () => {
    await expect(settle.proposeAlias(TENANT_B, {
      courier: 'pathao', sourceHeader: 'Other CN',
      normalizedHeader: 'other_cn', field: 'consignmentId',
      fieldLabel: 'Consignment / tracking ID', alwaysUse: true, actor: 'u1',
    })).rejects.toThrow('already mapped to Consignment / tracking ID');
  });

  it('deactivate rival + activate candidate zero-diff', async () => {
    const oldOff = await prismaA.courierSettlementColumnAlias.update({
      where: { id: 'alias-rival-a' }, data: { active: false },
    });
    const { updated: newOff } = await settle.deactivateAlias(TENANT_B, 'alias-rival-b');
    assertZeroDiff('deactivate', normalized(oldOff), normalized(newOff));
    const candA = await prismaA.courierSettlementColumnAlias.findFirst({
      where: { courier: 'pathao', sourceHeader: 'Consignment ID' },
    });
    const oldOn = await prismaA.courierSettlementColumnAlias.update({
      where: { id: candA.id },
      data: { active: true, confidence: 1.0, lastUsedAt: new Date() },
    });
    const candB = await settle.activeAliases(TENANT_B, 'pathao');
    expect(candB).toHaveLength(0);
    const list = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT id FROM "CourierSettlementColumnAlias"
         WHERE tenant_id=$1 AND "sourceHeader"='Consignment ID'`, [TENANT_B]));
    const { updated: newOn } = await settle.activateAlias(TENANT_B, list[0].id as string);
    assertZeroDiff('activate', normalized(oldOn), normalized(newOn));
    const activeB = await settle.activeAliases(TENANT_B, 'pathao');
    expect(activeB).toEqual([{
      courier: 'pathao', sourceHeader: 'Consignment ID',
      field: 'consignmentId', active: true,
    }]);
  });

  it('materialize: stale deleted, prior updated, new created zero-diff', async () => {
    const findings = [
      { id: 'NO_MATCH', severity: 'yellow', blocking: false, message: 'still no match' },
      { id: 'NEW_RULE', severity: 'red', blocking: true, message: 'new red' },
    ];
    // Old path: exact service $transaction shape.
    const existing = await prismaA.courierSettlementException.findMany({
      where: { invoiceId: 'inv-a', rowId: 'row-a' },
    });
    await prismaA.$transaction(async (tx: any) => {
      for (const ex of existing) {
        if (!findings.some((f) => f.id === ex.ruleId)) {
          await tx.courierSettlementException.delete({ where: { id: ex.id } });
        }
      }
      for (const finding of findings) {
        const prior = existing.find((e: any) => e.ruleId === finding.id);
        const blocked = finding.blocking || finding.severity === 'red';
        if (prior) {
          await tx.courierSettlementException.update({
            where: { id: prior.id },
            data: { severity: finding.severity, blocked, message: finding.message, context: {} },
          });
        } else {
          await tx.courierSettlementException.create({
            data: {
              invoiceId: 'inv-a', rowId: 'row-a', orderId: null,
              dispatchId: null, ruleId: finding.id,
              severity: finding.severity, blocked, status: 'open',
              message: finding.message, context: {},
            },
          });
        }
      }
    });
    await settle.materializeExceptions(TENANT_B, {
      invoiceId: 'inv-b', rowId: 'row-b', findings, context: {},
    });
    const oldSet = await prismaA.courierSettlementException.findMany({
      where: { invoiceId: 'inv-a', rowId: 'row-a' },
      orderBy: { ruleId: 'asc' },
    });
    const newSet = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT "ruleId", severity, status, blocked, message
         FROM "CourierSettlementException"
         WHERE tenant_id=$1 AND "invoiceId"='inv-b' AND "rowId"='row-b'
         ORDER BY "ruleId" ASC`, [TENANT_B]));
    assertZeroDiff(
      'materialize',
      normalized(oldSet.map((e: any) => ({
        ruleId: e.ruleId, severity: e.severity, status: e.status,
        blocked: e.blocked, message: e.message,
      }))),
      normalized(newSet),
    );
  });

  it('materialize FK failure rolls back the stale delete (P2003)', async () => {
    await seed(TENANT_B, 'CourierSettlementException', [
      { id: 'ex-rollback-b', invoiceId: 'inv-b', rowId: 'row-b',
        ruleId: 'ROLLBACK_STALE', severity: 'yellow', status: 'open',
        blocked: false, message: 'keep me', context: '{}',
        createdAt: W, updatedAt: W },
    ]);
    await expect(settle.materializeExceptions(TENANT_B, {
      invoiceId: 'inv-b', rowId: 'row-b', orderId: 'missing-order',
      findings: [{ id: 'BOOM', severity: 'yellow', blocking: false, message: 'x' }],
      context: {},
    })).rejects.toMatchObject({ code: 'P2003' });
    const kept = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT id FROM "CourierSettlementException"
         WHERE tenant_id=$1 AND id='ex-rollback-b'`, [TENANT_B]));
    expect(kept).toHaveLength(1);
  });

  it('acknowledge yellow + refresh pre-finalize state zero-diff; red refused', async () => {
    await expect(
      settle.acknowledgeException(TENANT_B, 'inv-b', 'ex-red-b', 'u1'),
    ).rejects.toThrow('Red exceptions cannot be acknowledged');
    const oldAck = await prismaA.courierSettlementException.update({
      where: { id: 'ex-prior-a' },
      data: { status: 'acknowledged', resolvedAt: new Date(), resolvedBy: 'u1' },
    });
    const newAck = await settle.acknowledgeException(TENANT_B, 'inv-b', 'ex-prior-b', 'u1');
    assertZeroDiff('acknowledge', normalized(oldAck), normalized(newAck));
    // A: red open remains -> ISSUE_FOUND unchanged. B: NEW_RULE red +
    // ex-red open -> also unchanged. Remove reds, then refresh moves.
    await prismaA.courierSettlementException.deleteMany({
      where: { invoiceId: 'inv-a', severity: 'red' },
    });
    await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `DELETE FROM "CourierSettlementException"
         WHERE tenant_id=$1 AND "invoiceId"='inv-b' AND severity='red'`,
        [TENANT_B]));
    const result = await settle.refreshInvoiceState(TENANT_B, 'inv-b');
    // Yellow ROLLBACK_STALE remains open -> REVIEW_REQUIRED.
    expect(result).toEqual({ kind: 'changed', from: 'ISSUE_FOUND', to: 'REVIEW_REQUIRED' });
    await prismaA.courierSettlementInvoice.update({
      where: { id: 'inv-a' }, data: { state: 'REVIEW_REQUIRED' },
    });
    const stateB = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT state::text AS state FROM "CourierSettlementInvoice"
         WHERE tenant_id=$1 AND id='inv-b'`, [TENANT_B]));
    expect(stateB[0].state).toBe('REVIEW_REQUIRED');
  });

  it('activity record + dedupe replay null both paths', async () => {
    const oldRow = await prismaA.courierSettlementActivity.create({
      data: {
        invoiceId: 'inv-a', action: 'MAPPED', actor: 'u1',
        detail: { change: 'created' }, dedupeKey: 'map:x',
      },
    });
    const newRow = await settle.recordActivity(TENANT_B, {
      invoiceId: 'inv-b', action: 'MAPPED', actor: 'u1',
      detail: { change: 'created' }, dedupeKey: 'map:x',
    });
    assertZeroDiff('activity', normalized(oldRow), normalized(newRow));
    const replay = await settle.recordActivity(TENANT_B, {
      invoiceId: 'inv-b', action: 'MAPPED', actor: 'u1',
      detail: { change: 'created' }, dedupeKey: 'map:x',
    });
    expect(replay).toBeNull();
    await expect(prismaA.courierSettlementActivity.create({
      data: { invoiceId: 'inv-a', action: 'MAPPED', dedupeKey: 'map:x' },
    })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('manualMatch: match fields only, NO_MATCH cleared, zero-diff row', async () => {
    await prismaA.courierSettlementRow.update({
      where: { id: 'row-a' },
      data: {
        orderId: 'ord-a', dispatchId: 'dsp-a', credentialSetId: 'cred-1',
        matchMethod: 'MANUAL', matchedAt: new Date(),
        matchContext: { manualBy: 'u1', reason: 'verified', orderDisplayId: 'ORD-1001' },
      },
    });
    const oldRow = await prismaA.courierSettlementRow.findFirst({ where: { id: 'row-a' } });
    const { row: newRow } = await settle.manualMatchRow(
      TENANT_B, 'row-b', 'ord-b', 'verified', 'u1',
    );
    assertZeroDiff('manualMatch', normalized(oldRow), normalized(newRow));
  });

  it('rematch prepare indexes + apply + revalidate data', async () => {
    const prepared = await settle.rematchPrepare(TENANT_B, 'row-b');
    expect(prepared?.row.invoice.provider).toBe('pathao');
    expect(prepared?.indexes.orderByDisplayId.get('ord-1001')).toEqual({ id: 'ord-b' });
    expect(prepared?.indexes.dispatchByConsignment.get('cn-1')?.id).toBe('dsp-b');
    await settle.rematchApply(TENANT_B, 'row-b', {
      matchMethod: 'BY_CONSIGNMENT', matchContext: { auto: true },
      orderId: 'ord-b', dispatchId: 'dsp-b', credentialSetId: 'cred-1',
      matchedAt: new Date(),
    });
    const row = await settle.revalidateRowData(TENANT_B, 'row-b');
    expect(row.matchMethod).toBe('BY_CONSIGNMENT');
    expect(Number(row.declaredNet)).toBe(940);
    await expect(settle.rematchApply(TENANT_B, 'missing-row', {
      matchMethod: 'NONE', matchContext: null, orderId: null,
      dispatchId: null, credentialSetId: null, matchedAt: null,
    })).rejects.toMatchObject({ code: 'P2025' });
  });

  it('finance rule create + archive/bump zero-diff incl snapshot', async () => {
    const data = {
      netRule: 'declared_field', chargeComponents: [],
      identifierOrder: ['consignmentId'], residualThreshold: 100,
      tolerance: 1, note: null, approvedById: 'u1', approvedAt: new Date(),
    };
    const oldRule = await prismaA.courierSettlementFinanceRule.create({
      data: { courier: 'pathao', format: null, version: 1, approved: true, ...data },
    });
    const newRule = await settle.approveFinanceRuleWrite(
      TENANT_B, { courier: 'pathao' }, data,
    );
    assertZeroDiff('rule-create', normalized(oldRule), normalized(newRule));
    const data2 = { ...data, netRule: 'collected_minus_charges', note: 'v2' };
    await prismaA.courierSettlementFinanceRuleVersion.create({
      data: {
        ruleId: oldRule.id, version: oldRule.version,
        snapshot: {
          courier: 'pathao', format: null, netRule: 'declared_field',
          chargeComponents: [], residualThreshold: 100, tolerance: 1,
          identifierOrder: ['consignmentId'], note: null,
        },
        approvedById: 'u1', approvedAt: oldRule.approvedAt,
      },
    });
    const oldBumped = await prismaA.courierSettlementFinanceRule.update({
      where: { id: oldRule.id },
      data: { ...data2, approved: true, version: { increment: 1 } },
    });
    const newBumped = await settle.approveFinanceRuleWrite(
      TENANT_B, { courier: 'pathao' }, data2,
    );
    assertZeroDiff('rule-bump', normalized(oldBumped), normalized(newBumped));
    const versions = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT version, snapshot FROM "CourierSettlementFinanceRuleVersion"
         WHERE tenant_id=$1 ORDER BY version ASC`, [TENANT_B]));
    expect(versions).toHaveLength(1);
    expect((versions[0].snapshot as any).netRule).toBe('declared_field');
  });
});

describe('packet19d manager writes equivalence', () => {
  it('timeline append zero-diff; report-cache upsert zero-diff', async () => {
    const entry = {
      type: 'courier', courier: 'pathao', status: 'DISPATCH_FAILED',
      timestamp: '2026-12-17T10:00:00.000Z', note: 'boom',
    };
    const current = await prismaA.order.findFirst({
      where: { id: 'ord-a' }, select: { timeline: true },
    });
    await prismaA.order.update({
      where: { id: 'ord-a' },
      data: { timeline: [...current.timeline, entry] },
      select: { id: true },
    });
    await manager.appendOrderTimeline(TENANT_B, 'ord-b', entry);
    const oldOrder = await prismaA.order.findFirst({
      where: { id: 'ord-a' }, select: { timeline: true },
    });
    const newOrder = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT timeline FROM "Order" WHERE tenant_id=$1 AND id='ord-b'`,
        [TENANT_B]));
    assertZeroDiff('timeline', oldOrder.timeline, newOrder[0].timeline);

    const fetchedAt = new Date('2026-12-17T10:00:00.000Z');
    const expiresAt = new Date('2026-12-17T10:05:00.000Z');
    const report = { courier: 'pathao', phone: '01700000000', events: [] };
    const oldCache = await prismaA.courierReportCache.upsert({
      where: {
        tenantId_courier_phone: {
          tenantId: TENANT_A, courier: 'pathao', phone: '01700000000',
        },
      },
      create: {
        courier: 'pathao', phone: '01700000000', report,
        courierStatus: null, fetchedAt, expiresAt,
      },
      update: { report, courierStatus: null, fetchedAt, expiresAt },
    });
    await manager.upsertReportCache(
      TENANT_B, 'pathao', '01700000000', report, null, fetchedAt, expiresAt,
    );
    const newCache = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT courier, phone, report, "courierStatus" AS "courierStatus",
         ("fetchedAt" AT TIME ZONE 'UTC') AS "fetchedAt",
         ("expiresAt" AT TIME ZONE 'UTC') AS "expiresAt"
         FROM "CourierReportCache" WHERE tenant_id=$1`, [TENANT_B]));
    assertZeroDiff(
      'report-cache',
      normalized({
        courier: oldCache.courier, phone: oldCache.phone,
        report: oldCache.report, courierStatus: oldCache.courierStatus,
        fetchedAt: oldCache.fetchedAt, expiresAt: oldCache.expiresAt,
      }),
      normalized(newCache[0]),
    );
    expect(codeOf(new Error('x'))).toBeUndefined();
  });
});
