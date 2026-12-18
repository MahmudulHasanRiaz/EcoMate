import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { CustomerCreditDrizzleRepository } from '../../customer-credit/customer-credit-drizzle.repository';
import {
  CourierSettlementImportDrizzleRepository,
  type CommitImportInput,
} from '../courier-settlement-import-drizzle.repository';

/**
 * Golden twin-path, packet24-D courier import commit
 * (DEC-22): 'courier-settlement.import-commit' (requires
 * customer-credit.grant-spend + courier-settlement.writes).
 * Tenant A = Prisma statement twin (float per-row rounding,
 * unlocked due read, app-clock stamps), tenant B = Drizzle
 * repository (one money withTenant tx, exact bignumber,
 * invoice/order locks, DB clock). Identical seeds/inputs,
 * zero-diff final state except PINNED divergences:
 *  - exact settled sum rounded once vs Prisma float-round
 *    after every row (two 0.005 rows: exact 0.01, float
 *    0.02 — asserted separately, never in the twin diff);
 *  - concurrent double commit: B loser gets
 *    ConflictException after the invoice lock (Prisma loser
 *    would P2002 on the row/payment unique);
 *  - DB-clock timestamps / random UUIDs (normalized out).
 * Flags OFF in production; repository exercised directly.
 *
 * Run: PACKET24D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest src/courier-settlement/__tests__/packet24d-courier-import-commit.golden.spec.ts --runInBand
 */
const describeGolden =
  process.env.PACKET24D_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TABLES = [
  'OrderStatus', 'Order', 'Dispatch', 'Payment', 'CustomerCreditEntry',
  'CourierSettlementInvoice', 'CourierSettlementRow',
  'CourierSettlementException', 'CourierSettlementColumnAlias',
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
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "CourierSettlementInvoiceState" AS ENUM ('UPLOADED','ANALYZED','MAPPING_REQUIRED','IMPORTING','READY_FOR_REVIEW','REVIEW_REQUIRED','ISSUE_FOUND','FINALIZING','FINALIZED_PENDING_ACCOUNTING','ACCOUNTING_POSTED','ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED','ACCOUNTING_FAILED','ADJUSTED','RECONCILED','DISCARDED','SUPERSEDED_BY_REVISION');
CREATE TYPE "CourierSettlementRowClass" AS ENUM ('DATA','SUMMARY','FOOTER','UNKNOWN');
CREATE TYPE "CourierSettlementRowKind" AS ENUM ('DELIVERY','RETURN','FEE_ONLY','BILLING_ONLY','ADJUSTMENT','SUMMARY','FOOTER','UNKNOWN');
CREATE TYPE "CourierSettlementAccountingStatus" AS ENUM ('PENDING','POSTED','SKIPPED_ACCOUNTING_DISABLED','FAILED');
CREATE TYPE "CourierSettlementAliasOrigin" AS ENUM ('SYSTEM','LEARNED','MANUAL');
CREATE TABLE "OrderStatus" (${TENANT_COL}, id TEXT PRIMARY KEY, name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#6B7280', "nextStatuses" JSONB DEFAULT '[]'::jsonb,
  "isInitial" BOOLEAN NOT NULL DEFAULT false, "isFinal" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Order" (${TENANT_COL}, id TEXT PRIMARY KEY, "displayId" TEXT NOT NULL,
  "customerId" TEXT, "statusId" TEXT NOT NULL, total DECIMAL(10,2) NOT NULL,
  "paymentOptionType" "PaymentOptionType", "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PAYMENT_PENDING',
  "courierConsignmentId" TEXT, "courierTrackingCode" TEXT, "trashedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Dispatch" (${TENANT_COL}, id TEXT PRIMARY KEY, "orderId" TEXT,
  courier TEXT NOT NULL DEFAULT 'pathao', "consignmentId" TEXT, "trackingCode" TEXT,
  "credentialSetId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Payment" (${TENANT_COL}, id TEXT PRIMARY KEY, "orderId" TEXT NOT NULL
    REFERENCES "Order"(id),
  "gatewayCode" TEXT NOT NULL, "accountId" TEXT, amount DECIMAL(10,2) NOT NULL,
  "transactionId" TEXT, "providerPaymentId" TEXT, screenshot TEXT, account TEXT,
  "recordedBy" TEXT, "submittedBy" TEXT,
  "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status "PaymentStatus" NOT NULL DEFAULT 'PENDING', "verifiedBy" TEXT,
  "verifiedAt" TIMESTAMP(3), "verificationSource" TEXT, notes TEXT,
  "feeAmount" DECIMAL(10,2), "sourceOrderId" TEXT,
  "appliedCreditAmount" DECIMAL(10,2), "sourcePaymentId" TEXT,
  "journalEntryId" TEXT UNIQUE, "reversalJournalEntryId" TEXT UNIQUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX "Payment_tenant_transaction_gateway_key"
  ON "Payment"(tenant_id, "transactionId", "gatewayCode");
CREATE UNIQUE INDEX "Payment_tenant_provider_key"
  ON "Payment"(tenant_id, "providerPaymentId");
CREATE TABLE "CustomerCreditEntry" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "customerId" TEXT NOT NULL, "orderId" TEXT REFERENCES "Order"(id),
  "paymentId" TEXT REFERENCES "Payment"(id), amount DECIMAL(10,2) NOT NULL,
  reason TEXT NOT NULL, "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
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
CREATE UNIQUE INDEX "CourierSettlementInvoice_tenant_display_key"
  ON "CourierSettlementInvoice"(tenant_id, "displayId");
CREATE TABLE "CourierSettlementRow" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "invoiceId" TEXT NOT NULL REFERENCES "CourierSettlementInvoice"(id),
  "rowNumber" INT NOT NULL,
  "rowClass" "CourierSettlementRowClass" NOT NULL,
  "rowKind" "CourierSettlementRowKind" NOT NULL,
  "consignmentId" TEXT, "orderId" TEXT REFERENCES "Order"(id),
  "dispatchId" TEXT, "credentialSetId" TEXT, identifier TEXT,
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
CREATE UNIQUE INDEX "CourierSettlementRow_invoice_row_key"
  ON "CourierSettlementRow"("invoiceId", "rowNumber");
CREATE TABLE "CourierSettlementException" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "invoiceId" TEXT NOT NULL REFERENCES "CourierSettlementInvoice"(id),
  "rowId" TEXT REFERENCES "CourierSettlementRow"(id),
  "orderId" TEXT, "dispatchId" TEXT,
  "ruleId" TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'yellow',
  status TEXT NOT NULL DEFAULT 'open', blocked BOOLEAN NOT NULL DEFAULT false,
  message TEXT, context JSONB, "resolvedAt" TIMESTAMP(3), "resolvedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "CourierSettlementColumnAlias" (${TENANT_COL}, id TEXT PRIMARY KEY,
  courier TEXT NOT NULL, "sourceHeader" TEXT NOT NULL,
  "normalizedHeader" TEXT NOT NULL, field TEXT NOT NULL,
  confidence DECIMAL(5,2) NOT NULL DEFAULT 0,
  origin "CourierSettlementAliasOrigin" NOT NULL DEFAULT 'LEARNED',
  "ambiguityCount" INT NOT NULL DEFAULT 0, active BOOLEAN NOT NULL DEFAULT false,
  "createdBy" TEXT, "lastUsedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
${TABLES.map(rls).join('\n')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let repo: CourierSettlementImportDrizzleRepository;
let creditRepo: CustomerCreditDrizzleRepository;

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
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        'UUID',
      );
  }
  return value;
}

async function snapshot(tenantId: string, invoiceId: string) {
  return db.withTenant(tenantId, async (tx) => {
    const q = async (sql: string, params: unknown[] = [tenantId, invoiceId]) =>
      norm(await tx.query(sql, params));
    return {
      invoice: await q(
        `SELECT "displayId", courier, provider, "invoiceNo", "rowCount",
         state::text AS state, "sourceHeaders", "importProgress", "importStage"
         FROM "CourierSettlementInvoice" WHERE tenant_id = $1 AND id = $2`,
      ),
      rows: await q(
        `SELECT "rowNumber", "rowClass"::text AS "rowClass",
         "rowKind"::text AS "rowKind", "consignmentId", "orderId",
         "dispatchId", identifier,
         "declaredCollected"::text AS "declaredCollected",
         "declaredCharges"::text AS "declaredCharges",
         "declaredNet"::text AS "declaredNet",
         "effectiveCollected"::text AS "effectiveCollected",
         "effectiveCharges"::text AS "effectiveCharges",
         "effectiveNet"::text AS "effectiveNet",
         "matchMethod", ("matchedAt" IS NOT NULL) AS matched,
         "matchContext", "rawJson", normalized, "reviewState"
         FROM "CourierSettlementRow"
         WHERE tenant_id = $1 AND "invoiceId" = $2 ORDER BY "rowNumber"`,
      ),
      exceptions: await q(
        `SELECT e."ruleId", e.severity, e.status, e.blocked, e.message,
         e.context, r."rowNumber" AS "rowNumber", e."orderId"
         FROM "CourierSettlementException" e
         LEFT JOIN "CourierSettlementRow" r
           ON r.tenant_id = $1 AND r.id = e."rowId"
         WHERE e.tenant_id = $1 AND e."invoiceId" = $2
         ORDER BY e."ruleId"`,
      ),
      payments: await q(
        `SELECT "orderId", "gatewayCode", account, amount::text AS amount,
         "transactionId", "recordedBy", status::text AS status, notes
         FROM "Payment" WHERE tenant_id = $1
           AND "transactionId" LIKE $2 || ':%'
         ORDER BY "orderId"`,
      ),
      credit: await q(
        `SELECT "customerId", "orderId", amount::text AS amount, reason,
         ("paymentId" IS NOT NULL) AS "hasPayment"
         FROM "CustomerCreditEntry" WHERE tenant_id = $1 ORDER BY "orderId"`,
        [tenantId],
      ),
    };
  });
}

function mainInput(s: string): CommitImportInput {
  const row = (
    over: Partial<CommitImportInput['rows'][number]> &
      Pick<CommitImportInput['rows'][number], 'rowNumber'>,
  ): CommitImportInput['rows'][number] => ({
    rowClass: 'DATA',
    rowKind: 'DELIVERY',
    consignmentId: null,
    orderId: null,
    dispatchId: null,
    credentialSetId: null,
    identifier: null,
    declaredCollected: 0,
    declaredCharges: 0,
    declaredNet: 0,
    declaredResidual: 0,
    effectiveCollected: 0,
    effectiveCharges: 0,
    effectiveNet: 0,
    effectiveResidual: 0,
    matchMethod: 'NONE',
    matched: false,
    matchContext: {},
    rawJson: {},
    normalized: {},
    reviewState: 'green',
    ...over,
  });
  const rows = [
    row({
      rowNumber: 1, consignmentId: 'C1', orderId: `ord1-${s}`,
      dispatchId: `dsp1-${s}`, identifier: 'C1',
      declaredCollected: 100.1, declaredCharges: 10, declaredNet: 90.1,
      effectiveCollected: 100.1, effectiveCharges: 10, effectiveNet: 90.1,
      matchMethod: 'BY_CONSIGNMENT', matched: true,
      matchContext: { field: 'consignmentId' },
      rawJson: { 'Consignment ID': 'C1' },
    }),
    row({
      rowNumber: 2, consignmentId: 'C2', orderId: `ord1-${s}`,
      identifier: 'C2',
      declaredCollected: 200.2, declaredCharges: 20, declaredNet: 180.2,
      effectiveCollected: 200.2, effectiveCharges: 20, effectiveNet: 180.2,
      matchMethod: 'BY_CONSIGNMENT', matched: true,
    }),
    row({
      rowNumber: 3, rowKind: 'RETURN', orderId: `ord1-${s}`,
      declaredCollected: 999, effectiveCollected: 999,
      matchMethod: 'BY_CONSIGNMENT', matched: true,
    }),
    row({
      rowNumber: 4, orderId: `ord2-${s}`,
      declaredCollected: 50, effectiveCollected: 50,
      matchMethod: 'BY_ORDER_DISPLAYID', matched: true,
    }),
    row({
      rowNumber: 5, orderId: `ord3-${s}`,
      declaredCollected: 80, effectiveCollected: 80,
      matchMethod: 'BY_ORDER_DISPLAYID', matched: true,
    }),
    row({
      rowNumber: 6,
      declaredCollected: Number.NaN, declaredNet: Number.NaN,
      effectiveCollected: Number.NaN, effectiveNet: Number.NaN,
      reviewState: 'red',
    }),
    row({ rowNumber: 7, rowClass: 'SUMMARY', rowKind: 'SUMMARY' }),
  ];
  return {
    invoiceId: `inv-main-${s}`,
    acceptedStates: ['UPLOADED', 'ANALYZED', 'MAPPING_REQUIRED', 'IMPORTING'],
    state: 'ISSUE_FOUND',
    rowCount: rows.length,
    provider: 'pathao',
    courier: 'pathao',
    credentialSetId: null,
    invoiceNo: 'INV-9',
    invoiceDate: new Date('2026-11-30T10:00:00Z'),
    sourceHeaders: ['Consignment ID', 'Collected'],
    rows,
    exceptions: [
      {
        rowNumber: null, orderId: null, dispatchId: null,
        ruleId: 'INVOICE_RULE', severity: 'yellow', blocked: false,
        message: 'invoice finding', context: null,
      },
      {
        rowNumber: 6, orderId: null, dispatchId: null,
        ruleId: 'NO_MATCH', severity: 'red', blocked: true,
        message: 'no match', context: { rowNumber: 6 },
      },
    ],
    settlementRows: rows.map((r) => ({
      rowClass: r.rowClass,
      rowKind: r.rowKind,
      orderId: r.orderId,
      effectiveCollected: r.effectiveCollected,
    })),
    actor: 'u1',
  };
}

/** Prisma statement twin (float formulas verbatim) for tenant A. */
async function prismaTwinCommit(s: string): Promise<void> {
  const input = mainInput(s);
  const round = (v: number) => Math.round(v * 100) / 100;
  await db.withTenant(TENANT_A, async (tx) => {
    const existing = await tx.query(
      `SELECT count(*)::text AS n FROM "CourierSettlementRow"
       WHERE tenant_id = $1 AND "invoiceId" = $2`,
      [TENANT_A, input.invoiceId],
    );
    if (Number(existing[0].n) > 0) throw new Error('already imported');
    const idByRow = new Map<number, string>();
    for (const r of input.rows) {
      const id = `row${r.rowNumber}-${s}`;
      idByRow.set(r.rowNumber, id);
      await tx.query(
        `INSERT INTO "CourierSettlementRow"
         (tenant_id, id, "invoiceId", "rowNumber", "rowClass", "rowKind",
          "consignmentId", "orderId", "dispatchId", "credentialSetId",
          identifier, "declaredCollected", "declaredCharges", "declaredNet",
          "declaredResidual", "effectiveCollected", "effectiveCharges",
          "effectiveNet", "effectiveResidual", "matchMethod", "matchedAt",
          "matchContext", "rawJson", normalized, "reviewState", "updatedAt")
         VALUES ($1,$2,$3,$4,$5::"CourierSettlementRowClass",
          $6::"CourierSettlementRowKind",$7,$8,$9,$10,$11,
          $12::numeric,$13::numeric,$14::numeric,$15::numeric,
          $16::numeric,$17::numeric,$18::numeric,$19::numeric,$20,
          CASE WHEN $21 THEN $22::timestamp END,
          $23::jsonb,$24::jsonb,$25::jsonb,$26,$22::timestamp)`,
        [
          TENANT_A, id, input.invoiceId, r.rowNumber, r.rowClass, r.rowKind,
          r.consignmentId, r.orderId, r.dispatchId, r.credentialSetId,
          r.identifier,
          String(r.declaredCollected), String(r.declaredCharges),
          String(r.declaredNet), String(r.declaredResidual),
          String(r.effectiveCollected), String(r.effectiveCharges),
          String(r.effectiveNet), String(r.effectiveResidual),
          r.matchMethod, r.matched, W,
          JSON.stringify(r.matchContext), JSON.stringify(r.rawJson),
          JSON.stringify(r.normalized), r.reviewState,
        ],
      );
    }
    for (const [i, e] of input.exceptions.entries()) {
      await tx.query(
        `INSERT INTO "CourierSettlementException"
         (tenant_id, id, "invoiceId", "rowId", "orderId", "dispatchId",
          "ruleId", severity, status, blocked, message, context, "updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open',$9,$10,$11::jsonb,$12::timestamp)`,
        [
          TENANT_A, `exc${i}-${s}`, input.invoiceId,
          e.rowNumber === null ? null : idByRow.get(e.rowNumber),
          e.orderId, e.dispatchId, e.ruleId, e.severity, e.blocked,
          e.message, e.context === null ? null : JSON.stringify(e.context), W,
        ],
      );
    }
    // bookSettlementPayments float twin
    const settledByOrder = new Map<string, number>();
    for (const rec of input.settlementRows) {
      if (rec.rowClass !== 'DATA' || !rec.orderId) continue;
      if (rec.rowKind !== 'DELIVERY') continue;
      const collected = Number.isFinite(rec.effectiveCollected)
        ? rec.effectiveCollected
        : 0;
      if (!(collected > 0)) continue;
      settledByOrder.set(
        rec.orderId,
        round((settledByOrder.get(rec.orderId) ?? 0) + collected),
      );
    }
    const txnIds = [...settledByOrder.keys()].map(
      (o) => `${input.invoiceId}:${o}`,
    );
    const already = await tx.query(
      `SELECT "transactionId" FROM "Payment" WHERE tenant_id = $1
       AND "transactionId" = ANY($2::text[]) AND "gatewayCode" = 'courier_settlement'`,
      [TENANT_A, txnIds],
    );
    const booked = new Set(already.map((p) => p.transactionId as string));
    const dueOrders = await tx.query(
      `SELECT o.id, o.total::text AS total, o."customerId" FROM "Order" o
       WHERE o.tenant_id = $1 AND o.id = ANY($2::text[])`,
      [TENANT_A, [...settledByOrder.keys()]],
    );
    const duePayments = await tx.query(
      `SELECT p."orderId", p.amount::text AS amount, p.status::text AS status
       FROM "Payment" p WHERE p.tenant_id = $1 AND p."orderId" = ANY($2::text[])`,
      [TENANT_A, [...settledByOrder.keys()]],
    );
    for (const [orderId, settled] of settledByOrder) {
      const transactionId = `${input.invoiceId}:${orderId}`;
      if (booked.has(transactionId)) continue;
      const paymentId = `pay-${orderId}`;
      await tx.query(
        `INSERT INTO "Payment"
         (tenant_id, id, "orderId", "gatewayCode", amount, "transactionId",
          account, "recordedBy", "recordedAt", status, notes, "createdAt")
         VALUES ($1,$2,$3,'courier_settlement',$4::numeric,$5,'pathao',
          'staff:u1',$6::timestamp,'PAID'::"PaymentStatus",$7,$6::timestamp)`,
        [
          TENANT_A, paymentId, orderId, String(settled), transactionId, W,
          `Courier settlement ${input.invoiceId}: pathao collected ${settled}`,
        ],
      );
      const due = dueOrders.find((o) => o.id === orderId);
      if (due?.customerId) {
        const paidBefore = duePayments
          .filter((p) => p.orderId === orderId && p.status === 'PAID')
          .reduce((sum, p) => sum + Number(p.amount ?? 0), 0);
        const orderTotal = Number(due.total ?? 0);
        const marginal = round(
          Math.max(0, paidBefore + settled - orderTotal) -
            Math.max(0, paidBefore - orderTotal),
        );
        if (marginal > 0) {
          await tx.query(
            `INSERT INTO "CustomerCreditEntry"
             (tenant_id, id, "customerId", "orderId", "paymentId", amount,
              reason, "createdAt")
             VALUES ($1,$2,$3,$4,$5,$6::numeric,$7,$8::timestamp)`,
            [
              TENANT_A, `credit-${orderId}`, due.customerId, orderId,
              paymentId, String(marginal), `overpayment:${orderId}`, W,
            ],
          );
        }
      }
    }
    await tx.query(
      `UPDATE "CourierSettlementInvoice" SET
       state = $3::"CourierSettlementInvoiceState", "rowCount" = $4,
       provider = $5, courier = $6, "credentialSetId" = $7,
       "invoiceNo" = $8, "invoiceDate" = $9::timestamp,
       "sourceHeaders" = $10::jsonb, "updatedAt" = $9::timestamp
       WHERE tenant_id = $1 AND id = $2`,
      [
        TENANT_A, input.invoiceId, input.state, input.rowCount,
        input.provider, input.courier, input.credentialSetId,
        input.invoiceNo, W, JSON.stringify(input.sourceHeaders),
      ],
    );
  });
}

describeGolden('packet24d courier import commit golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet24d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      poolMax: 6,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet24d',
    };
    db = new DatabaseService({ config });
    repo = new CourierSettlementImportDrizzleRepository(db);
    creditRepo = new CustomerCreditDrizzleRepository(db);

    for (const [tenant, s] of [
      [TENANT_A, 'a'],
      [TENANT_B, 'b'],
    ] as const) {
      await db.withTenant(tenant, async (tx) => {
        const ins = (sql: string, params: unknown[]) => tx.query(sql, params);
        await ins(
          `INSERT INTO "OrderStatus" (id, name) VALUES ($1, 'Delivered')`,
          [`st-${s}`],
        );
        for (const [id, total, customer] of [
          [`ord1-${s}`, '250.00', `cust1-${s}`],
          [`ord2-${s}`, '100.00', `cust2-${s}`],
          [`ord3-${s}`, '500.00', null],
          [`ord-conc-${s}`, '10.00', null],
          [`ord-exact-${s}`, '0.00', `cust9-${s}`],
        ] as const) {
          await ins(
            `INSERT INTO "Order"
             (id, "displayId", "customerId", "statusId", total,
              "paymentOptionType", "paymentStatus")
             VALUES ($1,$2,$3,$4,$5::numeric,'CASH_ON_DELIVERY','PAYMENT_PENDING')`,
            [id, `ORD-${id}`, customer, `st-${s}`, total],
          );
        }
        await ins(
          `INSERT INTO "Dispatch" (id, "orderId", "consignmentId", "trackingCode")
           VALUES ($1,$2,'C1','T1')`,
          [`dsp1-${s}`, `ord1-${s}`],
        );
        await ins(
          `INSERT INTO "Payment"
           (id, "orderId", "gatewayCode", amount, "transactionId", status)
           VALUES ($1,$2,'bkash',20.00,$3,'PAID')`,
          [`pay-pre-${s}`, `ord1-${s}`, `pre-${s}`],
        );
        await ins(
          `INSERT INTO "Payment"
           (id, "orderId", "gatewayCode", amount, "transactionId", account, status, notes)
           VALUES ($1,$2,'courier_settlement',50.00,$3,'pathao','PAID',$4)`,
          [
            `pay-booked-${s}`,
            `ord2-${s}`,
            `inv-main-${s}:ord2-${s}`,
            `Courier settlement inv-main-${s}: pathao collected 50`,
          ],
        );
        await ins(
          `INSERT INTO "CourierSettlementColumnAlias"
           (id, courier, "sourceHeader", "normalizedHeader", field, active, "updatedAt")
           VALUES ($1,'pathao','Consignment ID','consignment_id','consignmentId',true,$2)`,
          [`alias-${s}`, W],
        );
        for (const [id, display, state, sha] of [
          [`inv-main-${s}`, 'CS-MAIN', 'ANALYZED', 'sha-main'],
          [`inv-conc-${s}`, 'CS-CONC', 'IMPORTING', 'sha-conc'],
          [`inv-rb-${s}`, 'CS-RB', 'ANALYZED', 'sha-rb'],
          [`inv-exact-${s}`, 'CS-EXACT', 'ANALYZED', 'sha-exact'],
          [`inv-claim-${s}`, 'CS-CLAIM', 'ANALYZED', 'sha-claim'],
        ] as const) {
          await ins(
            `INSERT INTO "CourierSettlementInvoice"
             (id, "displayId", courier, provider, "invoiceDate", state,
              "fileSha256", "fileOriginalName", "updatedAt")
             VALUES ($1,$2,'pathao','pathao',$3,$4::"CourierSettlementInvoiceState",$5,'f.csv',$3)`,
            [id, display, W, state, sha],
          );
        }
      });
    }
  }, 120_000);

  afterAll(async () => {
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
      await client.end().catch(() => undefined);
    }
  });

  it('zero-diff main commit + prepare reads + isolation', async () => {
    // prepare reads on B; cross-tenant probes see nothing of A-only ids
    expect(await repo.duplicateExists(TENANT_B, 'sha-main', 'inv-other-b')).toBe(true);
    expect(await repo.duplicateExists(TENANT_B, 'sha-main', 'inv-main-b')).toBe(false);
    expect(await repo.loadAliases(TENANT_B)).toHaveLength(1);
    const indexes = await repo.buildMatchIndexes(TENANT_B, {
      consignments: ['C1'],
      displayIds: ['ORD-ord1-b'],
      trackings: ['T1'],
    });
    expect(indexes.dispatchByConsignment.get('c1')?.orderId).toBe('ord1-b');
    expect(indexes.orderByDisplayId.get('ord-ord1-b')?.id).toBe('ord1-b');
    const facts = await repo.expectedOrderFacts(TENANT_B, ['ord1-b']);
    expect(facts[0]).toMatchObject({
      totalText: '250.00',
      statusName: 'Delivered',
      paymentOptionType: 'CASH_ON_DELIVERY',
    });
    expect(facts[0].payments).toHaveLength(1);
    expect(await repo.getInvoice(TENANT_B, 'inv-main-a')).toBeNull();
    expect(await repo.expectedOrderFacts(TENANT_B, ['ord1-a'])).toEqual([]);
    const crossIndexes = await repo.buildMatchIndexes(TENANT_B, {
      consignments: [],
      displayIds: ['ORD-ord1-a'],
      trackings: [],
    });
    expect(crossIndexes.orderByDisplayId.size).toBe(0);

    await prismaTwinCommit('a');
    const created = await repo.commitImport(TENANT_B, {
      ...mainInput('b'),
      grant: (tx, args) => creditRepo.grantInTx(tx, TENANT_B, args),
    });
    expect(created.state).toBe('ISSUE_FOUND');
    assertZeroDiff(
      'import-commit main',
      await snapshot(TENANT_A, 'inv-main-a'),
      await snapshot(TENANT_B, 'inv-main-b'),
    );
    // sequential replay conflicts, state unchanged
    await expect(
      repo.commitImport(TENANT_B, mainInput('b')),
    ).rejects.toThrow('already been imported');
  });

  it('concurrency: double commit exactly once, loser conflicts', async () => {
    const input = (s: string): CommitImportInput => ({
      ...mainInput(s),
      invoiceId: `inv-conc-${s}`,
      state: 'READY_FOR_REVIEW',
      rowCount: 1,
      rows: [
        {
          ...mainInput(s).rows[0],
          orderId: `ord-conc-${s}`,
          dispatchId: null,
          declaredCollected: 10,
          effectiveCollected: 10,
        },
      ],
      exceptions: [],
      settlementRows: [
        {
          rowClass: 'DATA',
          rowKind: 'DELIVERY',
          orderId: `ord-conc-${s}`,
          effectiveCollected: 10,
        },
      ],
    });
    const results = await Promise.allSettled([
      repo.commitImport(TENANT_B, input('b')),
      repo.commitImport(TENANT_B, input('b')),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason?.message)).toContain(
      'already been imported',
    );
    const counts = await db.withTenant(TENANT_B, async (tx) => ({
      rows: (
        await tx.query(
          `SELECT count(*)::text AS n FROM "CourierSettlementRow"
           WHERE tenant_id = $1 AND "invoiceId" = 'inv-conc-b'`,
          [TENANT_B],
        )
      )[0].n,
      payments: (
        await tx.query(
          `SELECT count(*)::text AS n FROM "Payment"
           WHERE tenant_id = $1 AND "transactionId" = 'inv-conc-b:ord-conc-b'`,
          [TENANT_B],
        )
      )[0].n,
    }));
    expect(counts).toEqual({ rows: '1', payments: '1' });
  });

  it('rollback: missing settlement order rolls back whole tx', async () => {
    const input: CommitImportInput = {
      ...mainInput('b'),
      invoiceId: 'inv-rb-b',
      state: 'READY_FOR_REVIEW',
      rowCount: 1,
      rows: [
        {
          ...mainInput('b').rows[0],
          orderId: null,
          dispatchId: null,
        },
      ],
      exceptions: mainInput('b').exceptions,
      settlementRows: [
        {
          rowClass: 'DATA',
          rowKind: 'DELIVERY',
          orderId: 'ord-missing-b',
          effectiveCollected: 10,
        },
      ],
    };
    await expect(repo.commitImport(TENANT_B, input)).rejects.toMatchObject({
      code: 'P2003',
    });
    const after = await db.withTenant(TENANT_B, async (tx) => ({
      invoice: await tx.query(
        `SELECT state::text AS state FROM "CourierSettlementInvoice"
         WHERE tenant_id = $1 AND id = 'inv-rb-b'`,
        [TENANT_B],
      ),
      rows: (
        await tx.query(
          `SELECT count(*)::text AS n FROM "CourierSettlementRow"
           WHERE tenant_id = $1 AND "invoiceId" = 'inv-rb-b'`,
          [TENANT_B],
        )
      )[0].n,
      exceptions: (
        await tx.query(
          `SELECT count(*)::text AS n FROM "CourierSettlementException"
           WHERE tenant_id = $1 AND "invoiceId" = 'inv-rb-b'`,
          [TENANT_B],
        )
      )[0].n,
    }));
    expect(after.invoice[0].state).toBe('ANALYZED');
    expect(after.rows).toBe('0');
    expect(after.exceptions).toBe('0');
  });

  it('pinned exact divergence: two 0.005 rows settle exact 0.01', async () => {
    const base = mainInput('b');
    const mkRow = (n: number) => ({
      ...base.rows[0],
      rowNumber: n,
      orderId: 'ord-exact-b',
      dispatchId: null,
      declaredCollected: 0.005,
      effectiveCollected: 0.005,
    });
    await repo.commitImport(TENANT_B, {
      ...base,
      invoiceId: 'inv-exact-b',
      state: 'READY_FOR_REVIEW',
      rowCount: 2,
      rows: [mkRow(1), mkRow(2)],
      exceptions: [],
      settlementRows: [1, 2].map(() => ({
        rowClass: 'DATA',
        rowKind: 'DELIVERY',
        orderId: 'ord-exact-b',
        effectiveCollected: 0.005,
      })),
      grant: (tx, args) => creditRepo.grantInTx(tx, TENANT_B, args),
    });
    const pay = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT amount::text AS amount FROM "Payment"
         WHERE tenant_id = $1 AND "transactionId" = 'inv-exact-b:ord-exact-b'`,
        [TENANT_B],
      ),
    );
    expect(pay[0].amount).toBe('0.01');
    // Prisma float twin would book 0.02 (round after every row)
    const round = (v: number) => Math.round(v * 100) / 100;
    expect(round(round(0.005) + 0.005)).toBe(0.02);
  });

  it('claim / stage / release / restore legs', async () => {
    expect(
      await repo.claimImporting(TENANT_B, 'inv-claim-b', [
        'UPLOADED',
        'ANALYZED',
        'MAPPING_REQUIRED',
      ]),
    ).toBe(1);
    expect(
      await repo.claimImporting(TENANT_B, 'inv-claim-b', ['ANALYZED']),
    ).toBe(0);
    await repo.stageImport(TENANT_B, 'inv-claim-b', 15, 'preparing');
    await repo.releaseImportClaim(TENANT_B, 'inv-claim-b', 'ANALYZED');
    let inv = await repo.getInvoice(TENANT_B, 'inv-claim-b');
    expect(inv).toMatchObject({
      state: 'ANALYZED',
      importProgress: 0,
      importStage: 'failed',
    });
    await repo.claimImporting(TENANT_B, 'inv-claim-b', ['ANALYZED']);
    await repo.restoreAfterEnqueueFailure(TENANT_B, 'inv-claim-b', 'ANALYZED');
    inv = await repo.getInvoice(TENANT_B, 'inv-claim-b');
    expect(inv).toMatchObject({
      state: 'ANALYZED',
      importProgress: 0,
      importStage: null,
    });
    await expect(
      repo.restoreAfterEnqueueFailure(TENANT_B, 'inv-missing-b', 'ANALYZED'),
    ).rejects.toMatchObject({ code: 'P2025' });
    // cross-tenant claim touches nothing
    expect(
      await repo.claimImporting(TENANT_B, 'inv-claim-a', ['ANALYZED']),
    ).toBe(0);
  });
});
