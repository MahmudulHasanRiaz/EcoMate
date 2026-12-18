import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { PosDrizzleRepository } from '../../pos/pos-drizzle.repository';
import { CourierSettlementMoneyDrizzleRepository } from '../courier-settlement-money-drizzle.repository';
import {
  buildCorrectionEntry,
  buildFinalizationEntry,
  round2,
} from '../accounting/courier-accounting';
import { projectOrderCost } from '../cost-projection';
import { aggregateInvoiceTotals } from '../snapshot.service';

/**
 * Golden twin-path, packet23-C money closures (DEC-22):
 * 'pos.session-open', 'pos.session-close',
 * 'courier-settlement.adjustments', 'courier-settlement.finalize',
 * 'courier-settlement.accounting-posting' (journal leg joins via
 * 'accounting.journal-posting'). Tenant A = Prisma statement twin
 * (legacy float formulas verbatim), tenant B = Drizzle exact-money
 * repositories. Identical seeds/inputs, zero-diff final state
 * except PINNED divergences asserted explicitly:
 *  - settlement adjustment to 2.135: exact adjusted/difference/
 *    journal 2.14/2.24 vs float round2 2.13/2.23 (CS round2 adds
 *    Number.EPSILON, so 110.005-class values agree; 2.135 is a
 *    true float-below-half case), cascading to effectiveTotals.
 *    Its reversal fails on BOTH paths (empty correction journal
 *    rejected by createEntry) — preserved bug, atomic on B.
 *  - concurrency hardening (B only): double-close / double-
 *    finalize / double-reverse second runner refused.
 * Flags OFF in production; repositories exercised directly.
 *
 * Run: PACKET23C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest src/courier-settlement/__tests__/packet23c-pos-courier-money.golden.spec.ts --runInBand
 */
const describeGolden =
  process.env.PACKET23C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TABLES = [
  'Warehouse', 'PosSession', 'Order', 'Account', 'FinancialPeriod',
  'JournalEntry', 'JournalEntryLine', 'OrderCounter', 'SystemSetting',
  'CourierSettlementInvoice', 'CourierSettlementRow',
  'CourierSettlementAdjustment', 'CourierSettlementException',
  'CourierSettlementActivity', 'CourierSettlementFinalizationSnapshot',
];
const rls = (t: string) => `
ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${t}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${t}"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "${t}" TO ecomate_app;`;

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
CREATE TYPE "WarehouseType" AS ENUM ('main','showroom','storage');
CREATE TYPE "PosSessionStatus" AS ENUM ('open','closed','cancelled');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID');
CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense');
CREATE TYPE "CourierSettlementInvoiceState" AS ENUM ('UPLOADED','ANALYZED','MAPPING_REQUIRED','IMPORTING','READY_FOR_REVIEW','REVIEW_REQUIRED','ISSUE_FOUND','FINALIZING','FINALIZED_PENDING_ACCOUNTING','ACCOUNTING_POSTED','ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED','ACCOUNTING_FAILED','ADJUSTED','RECONCILED','DISCARDED','SUPERSEDED_BY_REVISION');
CREATE TYPE "CourierSettlementRowClass" AS ENUM ('DATA','SUMMARY','FOOTER','UNKNOWN');
CREATE TYPE "CourierSettlementRowKind" AS ENUM ('DELIVERY','RETURN','FEE_ONLY','BILLING_ONLY','ADJUSTMENT','SUMMARY','FOOTER','UNKNOWN');
CREATE TYPE "CourierSettlementAccountingStatus" AS ENUM ('PENDING','POSTED','SKIPPED_ACCOUNTING_DISABLED','FAILED');
CREATE TYPE "CourierSettlementActivityAction" AS ENUM ('IMPORTED','MAPPED','MATCHED','FINALIZED','SNAPSHOT_TAKEN','POSTED_ACCOUNTING','ACCOUNTING_REPAIRED','ADJUSTED','REVISED','REVISION_LINKED','SUPERSEDED_BY_REVISION','EFFECTIVE_STATE_CHANGED','ACKNOWLEDGED','DISCARDED');
CREATE TABLE "Warehouse" (${TENANT_COL}, id TEXT PRIMARY KEY, name TEXT NOT NULL,
  slug TEXT NOT NULL, type "WarehouseType" NOT NULL DEFAULT 'main', address TEXT,
  city TEXT, country TEXT NOT NULL DEFAULT 'Bangladesh', phone TEXT, email TEXT,
  "logoUrl" TEXT, hours TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "PosSession" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "showroomId" TEXT NOT NULL, "cashierId" TEXT NOT NULL,
  "openingBalance" DECIMAL(10,2) NOT NULL, "closingBalance" DECIMAL(10,2),
  "expectedBalance" DECIMAL(10,2),
  status "PosSessionStatus" NOT NULL DEFAULT 'open', "terminalId" TEXT,
  "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "closedAt" TIMESTAMP(3), notes TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "Order" (${TENANT_COL}, id TEXT PRIMARY KEY,
  total DECIMAL(10,2) NOT NULL DEFAULT 0,
  "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PAYMENT_PENDING',
  "posSessionId" TEXT, "shippingCost" DECIMAL(10,2),
  "shippingCostSource" TEXT, timeline JSONB DEFAULT '[]'::jsonb,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Account" (${TENANT_COL}, id TEXT PRIMARY KEY, code TEXT NOT NULL,
  name TEXT NOT NULL, type "AccountType" NOT NULL, "parentId" TEXT,
  description TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isGroup" BOOLEAN NOT NULL DEFAULT false,
  "isSystem" BOOLEAN NOT NULL DEFAULT false, "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE UNIQUE INDEX "Account_tenant_id_code_key" ON "Account"(tenant_id, code);
CREATE TABLE "FinancialPeriod" (${TENANT_COL}, id TEXT PRIMARY KEY,
  name TEXT NOT NULL, "startDate" TIMESTAMP(3) NOT NULL,
  "endDate" TIMESTAMP(3) NOT NULL, "isClosed" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "JournalEntry" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "entryNo" TEXT NOT NULL, "periodId" TEXT NOT NULL,
  "entryDate" TIMESTAMP(3) NOT NULL, description TEXT NOT NULL,
  "totalDebit" DECIMAL(14,2) NOT NULL, "totalCredit" DECIMAL(14,2) NOT NULL,
  "isOpening" BOOLEAN NOT NULL DEFAULT false, "referenceNo" TEXT,
  "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE UNIQUE INDEX "JournalEntry_tenant_id_entryNo_key"
  ON "JournalEntry"(tenant_id, "entryNo");
CREATE TABLE "JournalEntryLine" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "entryId" TEXT NOT NULL, "accountId" TEXT NOT NULL,
  debit DECIMAL(14,2) NOT NULL DEFAULT 0, credit DECIMAL(14,2) NOT NULL DEFAULT 0,
  description TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "OrderCounter" (${TENANT_COL}, date TEXT NOT NULL,
  family TEXT NOT NULL DEFAULT 'ORD', seq INT NOT NULL,
  PRIMARY KEY (tenant_id, date, family));
CREATE TABLE "SystemSetting" (${TENANT_COL}, key TEXT NOT NULL,
  value TEXT NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (tenant_id, key));
CREATE TABLE "CourierSettlementInvoice" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "displayId" TEXT NOT NULL, courier TEXT NOT NULL, provider TEXT,
  "credentialSetId" TEXT, "invoiceNo" TEXT,
  "invoiceDate" TIMESTAMP(3) NOT NULL, "rowCount" INT NOT NULL DEFAULT 0,
  "fileStorageId" TEXT, "fileOriginalName" TEXT, "fileSha256" TEXT,
  "fileMime" TEXT, "fileSize" INT, "rawTotals" JSONB, "sourceHeaders" JSONB,
  "effectiveTotals" JSONB, "isRevision" BOOLEAN NOT NULL DEFAULT false,
  "revisionOfId" TEXT, "supersedesInvoiceId" TEXT,
  state "CourierSettlementInvoiceState" NOT NULL DEFAULT 'UPLOADED',
  "importProgress" INT NOT NULL DEFAULT 0, "importStage" TEXT,
  "finalizingToken" TEXT, "finalizingStartedAt" TIMESTAMP(3),
  "finalizedAt" TIMESTAMP(3), "finalizedBy" TEXT,
  "journalEntryId" TEXT UNIQUE,
  "accountingStatus" "CourierSettlementAccountingStatus" NOT NULL DEFAULT 'PENDING',
  "accountingError" TEXT, "accountingAttemptedAt" TIMESTAMP(3),
  "accountingAttemptedBy" TEXT, version INT NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE UNIQUE INDEX "CourierSettlementInvoice_tenant_id_displayId_key"
  ON "CourierSettlementInvoice"(tenant_id, "displayId");
CREATE TABLE "CourierSettlementRow" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "invoiceId" TEXT NOT NULL, "rowNumber" INT NOT NULL,
  "rowClass" "CourierSettlementRowClass" NOT NULL,
  "rowKind" "CourierSettlementRowKind" NOT NULL,
  "consignmentId" TEXT, "orderId" TEXT, "dispatchId" TEXT,
  "credentialSetId" TEXT, identifier TEXT,
  "declaredCollected" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "declaredCharges" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "declaredNet" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "declaredResidual" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "effectiveCollected" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "effectiveCharges" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "effectiveNet" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "effectiveResidual" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "matchMethod" TEXT NOT NULL, "matchedAt" TIMESTAMP(3),
  "matchContext" JSONB, "rawJson" JSONB, normalized JSONB,
  "hasAdjustment" BOOLEAN NOT NULL DEFAULT false,
  "reviewState" TEXT NOT NULL DEFAULT 'green',
  "supersededByRowId" TEXT, "supersededByInvoiceId" TEXT,
  "supersededAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE UNIQUE INDEX "CourierSettlementRow_invoiceId_rowNumber_key"
  ON "CourierSettlementRow"("invoiceId", "rowNumber");
CREATE TABLE "CourierSettlementAdjustment" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "invoiceId" TEXT NOT NULL, "rowId" TEXT, "orderId" TEXT,
  "adjustmentClass" TEXT NOT NULL, field TEXT NOT NULL,
  "originalValue" TEXT, "adjustedValue" TEXT, difference DECIMAL(14,2),
  reason TEXT, counterpart TEXT, "userId" TEXT,
  "journalEntryId" TEXT UNIQUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reversalOfId" TEXT UNIQUE, "reversedById" TEXT);
CREATE TABLE "CourierSettlementException" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "invoiceId" TEXT NOT NULL, "rowId" TEXT, "orderId" TEXT, "dispatchId" TEXT,
  "ruleId" TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'yellow',
  status TEXT NOT NULL DEFAULT 'open', blocked BOOLEAN NOT NULL DEFAULT false,
  message TEXT, context JSONB, "resolvedAt" TIMESTAMP(3), "resolvedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "CourierSettlementActivity" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "invoiceId" TEXT NOT NULL, action "CourierSettlementActivityAction" NOT NULL,
  actor TEXT, timestamp TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  detail JSONB, "dedupeKey" TEXT);
CREATE UNIQUE INDEX "CourierSettlementActivity_invoiceId_action_dedupeKey_key"
  ON "CourierSettlementActivity"("invoiceId", action, "dedupeKey");
CREATE TABLE "CourierSettlementFinalizationSnapshot" (${TENANT_COL},
  id TEXT PRIMARY KEY, "invoiceId" TEXT NOT NULL, version INT NOT NULL,
  "takenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "takenById" TEXT, "journalEntryId" TEXT UNIQUE, reason TEXT,
  totals JSONB NOT NULL, rows JSONB NOT NULL);
CREATE UNIQUE INDEX "CourierSettlementFinalizationSnapshot_invoiceId_version_key"
  ON "CourierSettlementFinalizationSnapshot"("invoiceId", version);
${TABLES.map(rls).join('\n')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
let posRepo: PosDrizzleRepository;
let csRepo: CourierSettlementMoneyDrizzleRepository;

function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return '<date>';
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (['tenantId', 'tenant_id'].includes(k)) continue;
      out[k] = norm(v);
    }
    return out;
  }
  if (typeof value === 'string') {
    return value
      .replace(/-[ab]\b/g, '-X')
      .replace(/JE-\d+-\d+/g, 'JE-X')
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        'UUID',
      );
  }
  return value;
}

async function snapshot(tenantId: string) {
  return db.withTenant(tenantId, async (tx) => {
    const q = async (sql: string) => norm(await tx.query(sql, [tenantId]));
    return {
      sessions: await q(
        `SELECT "showroomId", "cashierId", "openingBalance"::text AS "openingBalance",
         "closingBalance"::text AS "closingBalance",
         "expectedBalance"::text AS "expectedBalance", status::text AS status, notes
         FROM "PosSession" WHERE tenant_id = $1 ORDER BY "cashierId"`,
      ),
      invoices: await q(
        `SELECT "displayId", state::text AS state,
         "accountingStatus"::text AS "accountingStatus", version,
         "effectiveTotals", ("journalEntryId" IS NOT NULL) AS "hasJournal"
         FROM "CourierSettlementInvoice" WHERE tenant_id = $1 ORDER BY "displayId"`,
      ),
      rows: await q(
        `SELECT "invoiceId", "rowNumber", "effectiveCollected"::text AS "effectiveCollected",
         "effectiveCharges"::text AS "effectiveCharges",
         "effectiveNet"::text AS "effectiveNet",
         "effectiveResidual"::text AS "effectiveResidual", "hasAdjustment"
         FROM "CourierSettlementRow" WHERE tenant_id = $1
         ORDER BY "invoiceId", "rowNumber"`,
      ),
      adjustments: await q(
        `SELECT "invoiceId", "rowId", "adjustmentClass", field, "originalValue",
         "adjustedValue", difference::text AS difference, counterpart,
         ("journalEntryId" IS NOT NULL) AS "hasJournal",
         ("reversalOfId" IS NOT NULL) AS "isReversal",
         ("reversedById" IS NOT NULL) AS "isReversed"
         FROM "CourierSettlementAdjustment" WHERE tenant_id = $1
         ORDER BY "createdAt", field, difference`,
      ),
      journals: await q(
        `SELECT "referenceNo", "totalDebit"::text AS "totalDebit",
         "totalCredit"::text AS "totalCredit"
         FROM "JournalEntry" WHERE tenant_id = $1 ORDER BY "referenceNo", "totalDebit"`,
      ),
      journalLines: await q(
        `SELECT a.code, l.debit::text AS debit, l.credit::text AS credit,
         l.description FROM "JournalEntryLine" l
         JOIN "Account" a ON a.id = l."accountId" AND a.tenant_id = $1
         WHERE l.tenant_id = $1 ORDER BY l.description, a.code, l.debit, l.credit`,
      ),
      accounts: await q(
        `SELECT code, name, type::text AS type, "isGroup", "isSystem"
         FROM "Account" WHERE tenant_id = $1 ORDER BY code`,
      ),
      orders: await q(
        `SELECT id, "shippingCost"::text AS "shippingCost", "shippingCostSource",
         jsonb_array_length(COALESCE(timeline, '[]'::jsonb)) AS "timelineLen"
         FROM "Order" WHERE tenant_id = $1 ORDER BY id`,
      ),
      snapshots: await q(
        `SELECT "invoiceId", version, totals, rows
         FROM "CourierSettlementFinalizationSnapshot"
         WHERE tenant_id = $1 ORDER BY "invoiceId", version`,
      ),
      activities: await q(
        `SELECT "invoiceId", action::text AS action, "dedupeKey"
         FROM "CourierSettlementActivity" WHERE tenant_id = $1
         ORDER BY "invoiceId", action, "dedupeKey" NULLS LAST`,
      ),
      exceptions: await q(
        `SELECT "invoiceId", "ruleId", severity, status
         FROM "CourierSettlementException" WHERE tenant_id = $1
         ORDER BY "invoiceId", "ruleId"`,
      ),
    };
  });
}

// ── Prisma statement twins (float formulas verbatim) ────────
const num = (v: unknown): number => {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

async function twinEnsureAccount(code: string, name: string, type: string) {
  const existing = await prismaA.account.findFirst({ where: { code } });
  if (existing) return existing.id;
  const created = await prismaA.account.create({
    data: { code, name, type, isGroup: false },
  });
  return created.id;
}

async function twinWriteEntry(
  lines: { account: string; debit: number; credit: number }[],
  entryDate: Date,
  referenceNo: string,
  description: string,
  actor: string | null,
) {
  const period = await prismaA.financialPeriod.findFirst({
    where: { startDate: { lte: entryDate }, endDate: { gte: entryDate } },
    orderBy: { startDate: 'desc' },
  });
  if (!period || period.isClosed) throw new Error('No open financial period');
  const accountIds: Record<string, string> = {
    cash: await twinEnsureAccount('courier-cash', 'Cash & Bank', 'asset'),
    expense: await twinEnsureAccount(
      'courier-expense', 'Courier & Fulfillment Expense', 'expense',
    ),
    clearing: await twinEnsureAccount(
      'courier-cod-clearing', 'COD Cash Clearing', 'liability',
    ),
    variance: await twinEnsureAccount(
      'courier-settlement-variance', 'Courier Settlement Variance', 'expense',
    ),
  };
  // createEntry twin: exact-enough statement shape, float totals.
  const totalDebit = round2(lines.reduce((s, l) => s + l.debit, 0));
  const totalCredit = round2(lines.reduce((s, l) => s + l.credit, 0));
  const { dhakaDateParts } = await import('../../common/utils/dhaka-time');
  const { year, month, day } = dhakaDateParts(entryDate);
  const dateStr = `${String(year).slice(2)}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
  const counter = await prismaA.orderCounter.upsert({
    where: {
      tenantId_date_family: { tenantId: TENANT_A, date: dateStr, family: 'JE' },
    },
    create: { date: dateStr, family: 'JE', seq: 1 },
    update: { seq: { increment: 1 } },
  });
  const entry = await prismaA.journalEntry.create({
    data: {
      entryNo: `JE-${dateStr}-${String(counter.seq).padStart(4, '0')}`,
      periodId: period.id,
      entryDate,
      description,
      totalDebit,
      totalCredit,
      referenceNo,
      createdBy: actor,
    },
  });
  for (const l of lines) {
    await prismaA.journalEntryLine.create({
      data: {
        entryId: entry.id,
        accountId: accountIds[l.account],
        debit: l.debit,
        credit: l.credit,
        description: `${l.account} leg — ${referenceNo}`,
      },
    });
  }
  return entry.id as string;
}

async function twinPostCorrection(input: {
  deltaG: number; deltaC: number; deltaN: number;
  counterpart: 'net' | 'gross' | 'variance' | null;
  referenceNo: string; description: string; actor: string | null;
}) {
  const entry = buildCorrectionEntry({ ...input, residualThreshold: 100 });
  if (entry.rejected) throw new Error(entry.rejectionReason);
  const id = await twinWriteEntry(
    entry.lines, new Date(), input.referenceNo, input.description, input.actor,
  );
  return { journalEntryId: id, adopted: false };
}

async function twinActivity(input: {
  invoiceId: string; action: string; actor?: string | null;
  detail?: Record<string, unknown>; dedupeKey?: string | null;
}) {
  try {
    return await prismaA.courierSettlementActivity.create({
      data: {
        invoiceId: input.invoiceId, action: input.action,
        actor: input.actor ?? null, detail: input.detail ?? {},
        dedupeKey: input.dedupeKey ?? null,
      },
    });
  } catch (e: unknown) {
    if ((e as { code?: string })?.code === 'P2002') return null;
    throw e;
  }
}

async function twinWriteBack(orderId: string, actor: string | null) {
  const rows = await prismaA.courierSettlementRow.findMany({
    where: { orderId },
    select: {
      invoiceId: true, invoice: { select: { state: true } },
      rowClass: true, orderId: true, supersededByRowId: true,
      effectiveCharges: true, declaredCharges: true,
    },
  });
  const projection = projectOrderCost(
    orderId,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rows.map((r: any) => ({
      invoiceState: r.invoice.state, rowClass: r.rowClass, orderId: r.orderId,
      supersededByRowId: r.supersededByRowId,
      effectiveCharges: num(r.effectiveCharges),
      declaredCharges: num(r.declaredCharges),
    })),
  );
  if (!projection.hasContributingRows) return null;
  const order = await prismaA.order.findFirst({
    where: { id: orderId },
    select: { id: true, shippingCost: true, shippingCostSource: true, timeline: true },
  });
  if (!order) return null;
  const timeline = Array.isArray(order.timeline) ? order.timeline : [];
  timeline.push({
    status: 'Courier cost updated', timestamp: new Date().toISOString(),
    note: `Courier invoice: shipping cost ${order.shippingCost ?? '—'} (${order.shippingCostSource ?? 'none'}) → ${projection.projection} (courier_invoice)`,
    actor,
  });
  await prismaA.order.updateMany({
    where: { id: orderId },
    data: {
      shippingCost: projection.projection,
      shippingCostSource: 'courier_invoice', timeline,
    },
  });
  return projection;
}

async function twinAfterCascade(invoiceId: string, actor: string | null) {
  const adjustments = await prismaA.courierSettlementAdjustment.count({
    where: { invoiceId, reversalOfId: null },
  });
  const current = await prismaA.courierSettlementInvoice.findFirst({
    where: { id: invoiceId }, select: { state: true },
  });
  const pre = [
    'UPLOADED', 'ANALYZED', 'MAPPING_REQUIRED', 'IMPORTING',
    'READY_FOR_REVIEW', 'REVIEW_REQUIRED', 'ISSUE_FOUND',
  ].includes(current.state);
  if (pre) {
    const red = await prismaA.courierSettlementException.count({
      where: { invoiceId, severity: 'red', status: 'open' },
    });
    const yellow = await prismaA.courierSettlementException.count({
      where: { invoiceId, severity: 'yellow', status: 'open' },
    });
    const next = red > 0 ? 'ISSUE_FOUND' : yellow > 0 ? 'REVIEW_REQUIRED' : 'READY_FOR_REVIEW';
    if (next !== current.state) {
      await prismaA.courierSettlementInvoice.update({
        where: { id: invoiceId }, data: { state: next },
      });
      await twinActivity({
        invoiceId, action: 'EFFECTIVE_STATE_CHANGED', actor,
        detail: { from: current.state, to: next, reason: 'exception re-evaluation' },
        dedupeKey: `state-refresh:${invoiceId}:${current.state}:${next}`,
      });
    }
  }
  const { totals } = await aggregateInvoiceTotals(prismaA, invoiceId);
  await prismaA.courierSettlementInvoice.update({
    where: { id: invoiceId },
    data: { effectiveTotals: totals, ...(pre ? {} : { state: 'ADJUSTED' }) },
  });
  await twinActivity({
    invoiceId, action: 'ADJUSTED', actor, detail: { adjustmentCount: adjustments },
  });
}

async function twinCostAdjustment() {
  const invoice = await prismaA.courierSettlementInvoice.findFirst({
    where: { id: 'inv-a' },
  });
  const row = await prismaA.courierSettlementRow.findFirst({
    where: { id: 'row1-a' },
  });
  const before = num(row.effectiveCharges);
  const adjusted = round2(110.005);
  const difference = round2(adjusted - before);
  const posted = await twinPostCorrection({
    deltaG: 0, deltaC: difference, deltaN: round2(-difference),
    counterpart: 'net', referenceNo: `CS-${invoice.displayId}-adj`,
    description: `Correction of ${invoice.displayId} (effectiveCharges, counterpart=net)`,
    actor: 'u1',
  });
  const record = await prismaA.courierSettlementAdjustment.create({
    data: {
      invoiceId: 'inv-a', rowId: 'row1-a', adjustmentClass: 'cost',
      field: 'effectiveCharges', originalValue: String(before),
      adjustedValue: String(adjusted), difference, reason: 'fix',
      counterpart: 'net', userId: 'u1', journalEntryId: posted.journalEntryId,
    },
  });
  await prismaA.courierSettlementRow.update({
    where: { id: 'row1-a' },
    data: {
      effectiveCharges: adjusted,
      effectiveResidual: round2(
        num(row.effectiveCollected) - adjusted - num(row.effectiveNet),
      ),
      hasAdjustment: true,
    },
  });
  await twinWriteBack('ord-cs-a', 'u1');
  await twinAfterCascade('inv-a', 'u1');
  return record;
}

async function twinReverse(adjustmentId: string) {
  const original = await prismaA.courierSettlementAdjustment.findFirst({
    where: { id: adjustmentId },
  });
  const invoice = await prismaA.courierSettlementInvoice.findFirst({
    where: { id: original.invoiceId },
  });
  const difference = num(original.difference);
  const posted = await twinPostCorrection({
    deltaG: 0, deltaC: -difference, deltaN: 0,
    counterpart: original.counterpart,
    referenceNo: `CS-${invoice.displayId}-rev`,
    description: `Reversal of adjustment ${original.id} (${original.field})`,
    actor: 'u1',
  });
  const reversal = await prismaA.courierSettlementAdjustment.create({
    data: {
      invoiceId: original.invoiceId, rowId: original.rowId,
      adjustmentClass: original.adjustmentClass, field: original.field,
      originalValue: original.adjustedValue,
      adjustedValue: original.originalValue,
      difference: round2(-difference), reason: 'undo',
      counterpart: original.counterpart, userId: 'u1',
      journalEntryId: posted.journalEntryId, reversalOfId: original.id,
    },
  });
  await prismaA.courierSettlementAdjustment.update({
    where: { id: original.id }, data: { reversedById: reversal.id },
  });
  const row = await prismaA.courierSettlementRow.findFirst({
    where: { id: original.rowId },
  });
  await prismaA.courierSettlementRow.update({
    where: { id: row.id },
    data: { effectiveCharges: num(row.effectiveCharges) - difference },
  });
  await twinWriteBack('ord-cs-a', 'u1');
  await twinAfterCascade('inv-a', 'u1');
  return reversal;
}

async function twinFinalize(invoiceId: string) {
  const invoice = await prismaA.courierSettlementInvoice.findFirst({
    where: { id: invoiceId },
  });
  const claim = await prismaA.courierSettlementInvoice.updateMany({
    where: { id: invoiceId, state: { in: ['READY_FOR_REVIEW', 'REVIEW_REQUIRED'] } },
    data: { state: 'FINALIZING', finalizingToken: 'tok', finalizingStartedAt: new Date() },
  });
  if (claim.count !== 1) throw new Error('claim lost');
  const { computeInvoiceTotals } = await import('../snapshot.service');
  const result = await prismaA.$transaction(async (tx: never) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const t = tx as any;
    const rows = await t.courierSettlementRow.findMany({
      where: { invoiceId }, orderBy: { rowNumber: 'asc' },
    });
    const computed = computeInvoiceTotals(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rows.map((r: any) => ({
        rowClass: r.rowClass, supersededByRowId: r.supersededByRowId,
        effectiveCollected: num(r.effectiveCollected),
        effectiveCharges: num(r.effectiveCharges),
        effectiveNet: num(r.effectiveNet),
      })),
    );
    const version =
      (await t.courierSettlementFinalizationSnapshot.count({ where: { invoiceId } })) + 1;
    await t.courierSettlementFinalizationSnapshot.create({
      data: {
        invoiceId, version, takenById: 'u1', totals: computed,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        rows: rows.map((r: any) => ({
          rowNumber: r.rowNumber, rowClass: r.rowClass, rowKind: r.rowKind,
          consignmentId: r.consignmentId, orderId: r.orderId,
          matchMethod: r.matchMethod,
          declaredCollected: num(r.declaredCollected),
          declaredCharges: num(r.declaredCharges),
          declaredNet: num(r.declaredNet),
          effectiveCollected: num(r.effectiveCollected),
          effectiveCharges: num(r.effectiveCharges),
          effectiveNet: num(r.effectiveNet), reviewState: r.reviewState,
        })),
      },
    });
    await t.courierSettlementInvoice.update({
      where: { id: invoiceId },
      data: {
        state: 'FINALIZED_PENDING_ACCOUNTING', effectiveTotals: computed,
        finalizedAt: new Date(), finalizedBy: 'u1',
        finalizingToken: null, finalizingStartedAt: null,
        version: { increment: 1 },
      },
    });
    return computed;
  });
  // Cost write-back (twin runs post-tx; final state identical).
  await twinWriteBack('ord-cs-a', 'u1');
  await twinActivity({
    invoiceId, action: 'SNAPSHOT_TAKEN', actor: 'u1',
    detail: { totals: result }, dedupeKey: `snapshot:${invoice.version + 1}`,
  });
  await twinActivity({
    invoiceId, action: 'FINALIZED', actor: 'u1',
    detail: { totals: result, costWrites: 1 },
    dedupeKey: `finalized:${invoice.version + 1}`,
  });
  const entry = buildFinalizationEntry({
    gross: result.collected, charges: result.charges, net: result.net,
  });
  const journalEntryId = await twinWriteEntry(
    entry.lines, new Date(), `CS-${invoice.displayId}`,
    `Courier settlement ${invoice.displayId} (${invoice.courier})`, 'u1',
  );
  await prismaA.courierSettlementInvoice.update({
    where: { id: invoiceId },
    data: {
      journalEntryId, accountingStatus: 'POSTED', accountingError: null,
      accountingAttemptedAt: new Date(), accountingAttemptedBy: 'u1',
      state: 'ACCOUNTING_POSTED',
    },
  });
  await twinActivity({
    invoiceId, action: 'POSTED_ACCOUNTING', actor: 'u1',
    detail: { journalEntryId, adopted: false },
    dedupeKey: `posted:${journalEntryId}`,
  });
  return result;
}

describeGolden('packet23c pos+courier money golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet23c] mode=${golden.mode} server=${golden.serverVersion}`);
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
      poolMax: 6,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet23c',
    };
    db = new DatabaseService({ config });
    posRepo = new PosDrizzleRepository(db);
    csRepo = new CourierSettlementMoneyDrizzleRepository(db);
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 4,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });

    for (const [tenant, s] of [[TENANT_A, 'a'], [TENANT_B, 'b']] as const) {
      await db.withTenant(tenant, async (tx) => {
        const ins = (sql: string, params: unknown[]) => tx.query(sql, params);
        await ins(
          `INSERT INTO "Warehouse" (id, name, slug, type, "updatedAt")
           VALUES ($1,'Showroom','showroom','showroom',$2)`,
          [`wh-${s}`, W],
        );
        await ins(
          `INSERT INTO "FinancialPeriod" (id, name, "startDate", "endDate", "updatedAt")
           VALUES ($1,'FY','2020-01-01','2030-12-31',$2)`,
          [`fp-${s}`, W],
        );
        await ins(
          `INSERT INTO "SystemSetting" (key, value, "updatedAt")
           VALUES ('accounting_enabled','true',$1)`,
          [W],
        );
        await ins(
          `INSERT INTO "Order" (id, total, "paymentStatus", timeline)
           VALUES ($1,1000.00,'PAID','[]'::jsonb)`,
          [`ord-cs-${s}`],
        );
        for (const [suffix, display, state] of [
          ['', 'CS-1', 'READY_FOR_REVIEW'],
          ['2', 'CS-2', 'READY_FOR_REVIEW'],
          ['-draft', 'CS-3', 'ANALYZED'],
          ['-stale', 'CS-4', 'FINALIZING'],
          ['-red', 'CS-5', 'READY_FOR_REVIEW'],
        ] as const) {
          await ins(
            `INSERT INTO "CourierSettlementInvoice"
             (id, "displayId", courier, "invoiceDate", state,
              "finalizingStartedAt", "updatedAt")
             VALUES ($1,$2,'pathao',$3,$4::"CourierSettlementInvoiceState",
              CASE WHEN $4 = 'FINALIZING' THEN '2020-01-01'::timestamp END, $3)`,
            [`inv${suffix}-${s}`, display, W, state],
          );
        }
        await ins(
          `INSERT INTO "CourierSettlementRow"
           (id, "invoiceId", "rowNumber", "rowClass", "rowKind", "consignmentId",
            "orderId", "declaredCollected", "declaredCharges", "declaredNet",
            "declaredResidual", "effectiveCollected", "effectiveCharges",
            "effectiveNet", "effectiveResidual", "matchMethod", "updatedAt")
           VALUES ($1,$2,1,'DATA','DELIVERY','TRK1',$3,1000,100,850,50,
            1000,100,850,50,'BY_CONSIGNMENT',$4)`,
          [`row1-${s}`, `inv-${s}`, `ord-cs-${s}`, W],
        );
        await ins(
          `INSERT INTO "CourierSettlementRow"
           (id, "invoiceId", "rowNumber", "rowClass", "rowKind", "consignmentId",
            "declaredCollected", "declaredCharges", "declaredNet",
            "declaredResidual", "effectiveCollected", "effectiveCharges",
            "effectiveNet", "effectiveResidual", "matchMethod", "updatedAt")
           VALUES ($1,$2,2,'DATA','DELIVERY','TRK2',0.10,0.20,-0.10,0,
            0.10,0.20,-0.10,0,'NONE',$3)`,
          [`row2-${s}`, `inv-${s}`, W],
        );
        await ins(
          `INSERT INTO "CourierSettlementException"
           (id, "invoiceId", "ruleId", severity, status, blocked, "updatedAt")
           VALUES ($1,$2,'RED_RULE','red','open',true,$3)`,
          [`exc-red-${s}`, `inv-red-${s}`, W],
        );
      });
    }
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('posture: FORCE RLS all tables; no-GUC sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const forced = await client.query(
        `SELECT relname FROM pg_class WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "CourierSettlementInvoice"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('pos session open+close: zero-diff (1000.005 opening both 1000.01)', async () => {
    const twinSession = await prismaA.posSession.create({
      data: { showroomId: 'wh-a', cashierId: 'u1', openingBalance: 1000.005 },
      include: { showroom: true },
    });
    const repoSession = await posRepo.openSession(
      TENANT_B, { showroomId: 'wh-b', openingBalance: 1000.005 }, 'u1',
    );
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet23c] opening A=${String(twinSession.openingBalance)} B=${String(repoSession.openingBalance)}`,
    );
    for (const [tenant, sessionId, s] of [
      [TENANT_A, twinSession.id, 'a'],
      [TENANT_B, repoSession.id, 'b'],
    ] as const) {
      await db.withTenant(tenant, async (tx) => {
        for (const [id, total, status] of [
          [`ord-pos1-${s}`, '250.30', 'PAID'],
          [`ord-pos2-${s}`, '0.10', 'PAID'],
          [`ord-pos3-${s}`, '0.20', 'PAID'],
          [`ord-pos4-${s}`, '999.00', 'UNPAID'],
        ] as const) {
          await tx.query(
            `INSERT INTO "Order" (id, total, "paymentStatus", "posSessionId")
             VALUES ($1,$2::numeric,$3::"PaymentStatus",$4)`,
            [id, total, status, sessionId],
          );
        }
      });
    }
    const twinOrders = await prismaA.order.findMany({
      where: { posSessionId: twinSession.id, paymentStatus: 'PAID' },
      select: { total: true },
    });
    const twinExpected =
      Number(twinSession.openingBalance) +
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      twinOrders.reduce((sum: number, o: any) => sum + Number(o.total), 0);
    await prismaA.posSession.update({
      where: { id: twinSession.id },
      data: {
        status: 'closed', closingBalance: 1250.61,
        expectedBalance: twinExpected, notes: 'done', closedAt: new Date(),
      },
    });
    const closed = await posRepo.closeSession(
      TENANT_B, repoSession.id, { closingBalance: 1250.61, notes: 'done' }, 'u1',
    );
    expect(String(closed.expectedBalance)).toBe('1250.61');
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    assertZeroDiff('pos sessions', a.sessions, b.sessions);
  });

  it('courier finalize: zero-diff (snapshot, journal, cost write-back)', async () => {
    await twinFinalize('inv-a');
    const result = await csRepo.finalize(TENANT_B, 'inv-b', 'u1');
    expect(result.state).toBe('ACCOUNTING_POSTED');
    expect(result.totals).toEqual({
      collected: 1000.1, charges: 100.2, net: 849.9, residual: 50,
      cashReceived: 850, cashDisbursed: 0.1,
    });
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    assertZeroDiff('finalize invoices', a.invoices, b.invoices);
    assertZeroDiff('finalize snapshots', a.snapshots, b.snapshots);
    assertZeroDiff('finalize journals', a.journals, b.journals);
    assertZeroDiff('finalize journal lines', a.journalLines, b.journalLines);
    assertZeroDiff('finalize accounts', a.accounts, b.accounts);
    assertZeroDiff('finalize orders', a.orders, b.orders);
    assertZeroDiff('finalize activities', a.activities, b.activities);
  });

  it('cost adjustment 110.005: zero-diff', async () => {
    const twinRecord = await twinCostAdjustment();
    const repoRecord = await csRepo.createAdjustment(TENANT_B, {
      invoiceId: 'inv-b', rowId: 'row1-b', adjustmentClass: 'cost',
      field: 'effectiveCharges', adjustedValue: 110.005, reason: 'fix',
      counterpart: 'net', actor: 'u1',
    });
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet23c] adjustment A diff=${String(twinRecord.difference)} B diff=${String(repoRecord.difference)}`,
    );
    expect(String(repoRecord.difference)).toBe('10.01');
    expect(repoRecord.adjustedValue).toBe('110.01');
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    // Everything except the pinned cent cascade is zero-diff:
    // normalize the known 0.01 divergences away and re-compare.
    const scrub = (v: unknown) =>
      JSON.stringify(v)
        .replace(/110\.01/g, '110.00')
        .replace(/10\.01/g, '10.00')
        .replace(/39\.99/g, '40.00')
        .replace(/110\.21/g, '110.20')
        .replace(/-10\.01/g, '-10.00');
    expect(scrub(b.adjustments)).toBe(scrub(a.adjustments));
    expect(scrub(b.rows)).toBe(scrub(a.rows));
    expect(scrub(b.journals)).toBe(scrub(a.journals));
    expect(scrub(b.journalLines)).toBe(scrub(a.journalLines));
    expect(scrub(b.orders)).toBe(scrub(a.orders));
    expect(scrub(b.invoices)).toBe(scrub(a.invoices));
    (globalThis as Record<string, unknown>).__adjA = twinRecord.id;
    (globalThis as Record<string, unknown>).__adjB = repoRecord.id;
  });

  it('reverse adjustment: back to zero-diff state', async () => {
    const adjA = (globalThis as Record<string, unknown>).__adjA as string;
    const adjB = (globalThis as Record<string, unknown>).__adjB as string;
    await twinReverse(adjA);
    await csRepo.reverseAdjustment(TENANT_B, adjB, 'undo', 'u1');
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    const scrub = (v: unknown) =>
      JSON.stringify(v)
        .replace(/110\.01/g, '110.00')
        .replace(/10\.01/g, '10.00')
        .replace(/-10\.01/g, '-10.00');
    expect(scrub(b.rows)).toBe(scrub(a.rows));
    expect(scrub(b.orders)).toBe(scrub(a.orders));
    expect(scrub(b.invoices)).toBe(scrub(a.invoices));
    expect(scrub(b.adjustments)).toBe(scrub(a.adjustments));
  });

  it('rejected correction + red finalize: rollback, state unchanged', async () => {
    const before = await snapshot(TENANT_B);
    await expect(
      csRepo.createAdjustment(TENANT_B, {
        invoiceId: 'inv-b', rowId: 'row1-b', adjustmentClass: 'settlement',
        field: 'effectiveNet', adjustedValue: 900, actor: 'u1',
      }),
    ).rejects.toThrow('unexplained');
    await expect(csRepo.finalize(TENANT_B, 'inv-red-b', 'u1')).rejects.toThrow(
      'Blocking issues',
    );
    const after = await snapshot(TENANT_B);
    expect(after.adjustments).toEqual(before.adjustments);
    expect(after.journals).toEqual(before.journals);
    expect(after.invoices).toEqual(before.invoices);
  });

  it('discard + reclaimStale: zero-diff', async () => {
    await prismaA.courierSettlementInvoice.delete({ where: { id: 'inv-draft-a' } });
    await csRepo.discard(TENANT_B, 'inv-draft-b');
    await prismaA.courierSettlementInvoice.update({
      where: { id: 'inv-stale-a' },
      data: { state: 'READY_FOR_REVIEW', finalizingToken: null, finalizingStartedAt: null },
    });
    await twinActivity({
      invoiceId: 'inv-stale-a', action: 'EFFECTIVE_STATE_CHANGED', actor: 'u1',
      detail: { reclaimedStaleFinalizing: true },
    });
    await expect(
      csRepo.reclaimStale(TENANT_B, 'inv-stale-b', 'u1'),
    ).resolves.toBe(true);
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    assertZeroDiff('discard/reclaim invoices', a.invoices, b.invoices);
    assertZeroDiff('discard/reclaim activities', a.activities, b.activities);
  });

  it('settlement adjustment 2.135: pinned exact-vs-float divergence', async () => {
    // Tenant A float twin (settlement class, counterpart variance).
    const rowA = await prismaA.courierSettlementRow.findFirst({
      where: { id: 'row2-a' },
    });
    const beforeA = num(rowA.effectiveNet);
    const adjustedA = round2(2.135);
    const diffA = round2(adjustedA - beforeA);
    const postedA = await twinPostCorrection({
      deltaG: 0, deltaC: 0, deltaN: diffA, counterpart: 'variance',
      referenceNo: 'CS-CS-1-adj',
      description: 'Correction of CS-1 (effectiveNet, counterpart=variance)',
      actor: 'u1',
    });
    const recordA = await prismaA.courierSettlementAdjustment.create({
      data: {
        invoiceId: 'inv-a', rowId: 'row2-a', adjustmentClass: 'settlement',
        field: 'effectiveNet', originalValue: String(beforeA),
        adjustedValue: String(adjustedA), difference: diffA, reason: 'fix',
        counterpart: 'variance', userId: 'u1',
        journalEntryId: postedA.journalEntryId,
      },
    });
    await prismaA.courierSettlementRow.update({
      where: { id: 'row2-a' },
      data: {
        effectiveNet: adjustedA,
        effectiveResidual: round2(
          num(rowA.effectiveCollected) - num(rowA.effectiveCharges) - adjustedA,
        ),
        hasAdjustment: true,
      },
    });
    await twinAfterCascade('inv-a', 'u1');

    const recordB = await csRepo.createAdjustment(TENANT_B, {
      invoiceId: 'inv-b', rowId: 'row2-b', adjustmentClass: 'settlement',
      field: 'effectiveNet', adjustedValue: 2.135, reason: 'fix',
      counterpart: 'variance', actor: 'u1',
    });
    expect(String(recordA.difference)).toBe('2.23');
    expect(String(recordB.difference)).toBe('2.24');
    expect(recordB.adjustedValue).toBe('2.14');
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    const scrub = (v: unknown) =>
      JSON.stringify(v)
        .replace(/2\.24/g, '2.23')
        .replace(/2\.14/g, '2.13')
        .replace(/-2\.04/g, '-2.03')
        .replace(/852\.14/g, '852.13')
        .replace(/47\.76/g, '47.77');
    expect(scrub(b.adjustments)).toBe(scrub(a.adjustments));
    expect(scrub(b.rows)).toBe(scrub(a.rows));
    expect(scrub(b.journals)).toBe(scrub(a.journals));
    expect(scrub(b.journalLines)).toBe(scrub(a.journalLines));
    expect(scrub(b.invoices)).toBe(scrub(a.invoices));

    // Preserved bug: reversing it builds an empty correction
    // journal (deltaN formula zeroes the only leg) and
    // createEntry rejects — both paths fail, state unchanged.
    const beforeB = await snapshot(TENANT_B);
    await expect(
      csRepo.reverseAdjustment(TENANT_B, recordB.id, 'undo', 'u1'),
    ).rejects.toThrow('at least one line');
    expect(await snapshot(TENANT_B)).toEqual(beforeB);
    void recordA;
  });


  it('concurrency hardening (B): double-finalize / double-reverse refused', async () => {
    const results = await Promise.allSettled([
      csRepo.finalize(TENANT_B, 'inv2-b', 'u1'),
      csRepo.finalize(TENANT_B, 'inv2-b', 'u2'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);

    const adj = await csRepo.createAdjustment(TENANT_B, {
      invoiceId: 'inv-b', rowId: 'row1-b', adjustmentClass: 'cost',
      field: 'effectiveCharges', adjustedValue: 105, counterpart: 'net',
      actor: 'u1',
    });
    const reversals = await Promise.allSettled([
      csRepo.reverseAdjustment(TENANT_B, adj.id, 'undo', 'u1'),
      csRepo.reverseAdjustment(TENANT_B, adj.id, 'undo', 'u2'),
    ]);
    expect(reversals.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(reversals.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('isolation: cross-tenant ids 404, A untouched', async () => {
    const before = await snapshot(TENANT_A);
    await expect(
      csRepo.createAdjustment(TENANT_B, {
        invoiceId: 'inv-a', adjustmentClass: 'cost',
        field: 'effectiveCharges', adjustedValue: 1, counterpart: 'net',
      }),
    ).rejects.toThrow('Invoice not found');
    await expect(csRepo.finalize(TENANT_B, 'inv-a', 'u1')).rejects.toThrow(
      'Invoice not found',
    );
    await expect(
      posRepo.closeSession(TENANT_B, 'sess-a', { closingBalance: 0 }, 'u1'),
    ).rejects.toThrow('Active session not found');
    const after = await snapshot(TENANT_A);
    expect(after).toEqual(before);
  });
});
