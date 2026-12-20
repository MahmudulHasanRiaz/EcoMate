import { Client, Pool } from 'pg';
import { Decimal } from '../../src/database/shared-types';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { HrScheduleDrizzleRepository } from '../../src/hr-schedule/hr-schedule-drizzle.repository';
import { CourierSettlementDrizzleRepository } from '../../src/courier-settlement/courier-settlement-drizzle.repository';
import { CommissionsDrizzleRepository } from '../../src/commissions/commissions-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet16-A (DEC-22): owed
 * real-DB proof for packet15 dual-path reads hr-schedule.reads,
 * courier-settlement.reads, commissions.reads on embedded PG.
 * New path = repositories on withTenant (tenant_id=$1 + FORCE
 * RLS, read-only). Old-shape = hand-built Prisma-shape
 * expectations (Decimal via JSON = exact ::text string, Dates
 * ISO). Tenant B traps: same business keys (EMP-001, CS-A1,
 * ORD-A1, central-a1, Confirmed) plus cross-tenant references in
 * both directions (A rows pointing at B ids and vice versa) —
 * FKs omitted so those references can exist; under RLS the
 * joined parent/child must read as absent on both paths.
 * Traps: money trailing zeros / zero / negative sign splits,
 * SQL-NULL vs JSON-null, nullable sort (finance format NULLS
 * LAST), createdAt/qualifiedAt/timestamp ties -> id tiebreaker,
 * Bangla text, empty-string lastName, search ILIKE literal
 * % _ \ escaping, department-over-employee filter precedence.
 * groupBy row order is Prisma-unspecified: those arrays are
 * sorted by their group key before the zero-diff compare.
 */

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const W = (d: string) => `${d} 10:00:00`;
const D = (d: string) => `${d}T10:00:00.000Z`;
const T = 'TEXT';
const TS = 'TIMESTAMP(3)';
const DEC = 'DECIMAL(14,2)';
const DEC10 = 'DECIMAL(10,2)';

const TABLES: Record<string, [string, string][]> = {
  Department: [['name', T]],
  Employee: [
    ['employeeId', T], ['betterAuthUserId', T], ['departmentId', T],
    ['profilePictureUrl', T],
  ],
  // UserProfile model is @@map("User") — the physical table name.
  User: [
    ['firstName', T], ['lastName', T], ['betterAuthUserId', T], ['email', T],
  ],
  WeeklyOff: [
    ['employeeId', T], ['dayOfWeek', 'INTEGER'], ['effectiveTo', TS],
    ['note', T],
  ],
  EmploymentHistory: [
    ['employeeId', T], ['field', '"EmploymentHistoryField"'],
    ['oldValue', T], ['newValue', T], ['effectiveFrom', TS],
    ['changedById', T],
  ],
  OrderStatus: [
    ['name', T], ['color', T], ['nextStatuses', 'JSONB'],
    ['isInitial', 'BOOLEAN'], ['isFinal', 'BOOLEAN'],
    ['sortOrder', 'INTEGER'], ['createdAt', TS],
  ],
  Order: [
    ['displayId', T], ['statusId', T], ['subtotal', DEC10],
    ['shippingCharge', DEC10], ['total', DEC10], ['courierStatus', T],
    ['paymentOptionType', '"PaymentOptionType"'], ['trashedAt', TS],
  ],
  Payment: [
    ['orderId', T], ['amount', DEC10], ['status', '"PaymentStatus"'],
    ['appliedCreditAmount', DEC10], ['gatewayCode', T],
  ],
  Dispatch: [
    ['orderId', T], ['courier', '"CourierService"'], ['credentialSetId', T],
  ],
  OrderStatusTransition: [
    ['fromStatus', T], ['toStatus', T], ['actorUserId', T],
    ['occurredAt', TS], ['isFirstForStatus', 'BOOLEAN'],
  ],
  CommissionRuleV2: [
    ['employeeId', T], ['name', T], ['purpose', T],
    ['amountType', '"CommissionAmountType"'], ['amount', DEC10],
    ['valueBasis', T], ['minOrderAmount', DEC10], ['capPerOrder', DEC10],
    ['minimumCount', 'INTEGER'], ['thresholdPeriod', T],
    ['effectiveFrom', TS], ['effectiveTo', TS], ['isActive', 'BOOLEAN'],
    ['createdById', T], ['createdAt', TS], ['updatedAt', TS],
  ],
  CommissionLedgerV2: [
    ['employeeId', T], ['orderId', T], ['ruleId', T], ['purpose', T],
    ['transitionId', T], ['qualifiedAt', TS],
    ['amountType', '"CommissionAmountType"'], ['ruleAmount', DEC10],
    ['valueBasis', T], ['sourceAmount', DEC10], ['amount', DEC10],
    ['capApplied', 'BOOLEAN'], ['minimumCount', 'INTEGER'],
    ['thresholdPeriod', T], ['countAtQualification', 'INTEGER'],
    ['periodKey', T], ['status', '"LedgerStatus"'], ['payslipId', T],
    ['createdAt', TS],
  ],
  CommissionReversalV2: [
    ['ledgerId', T], ['amount', DEC10], ['refundedAmount', DEC10],
    ['reason', T], ['reversedAt', TS],
  ],
  CommissionRule: [
    ['employeeId', T], ['triggerStatusId', T],
    ['amountType', '"CommissionAmountType"'], ['amount', DEC10],
    ['valueBasis', T], ['minOrderAmount', DEC10], ['capPerOrder', DEC10],
    ['isActive', 'BOOLEAN'], ['createdById', T], ['createdAt', TS],
    ['updatedAt', TS],
  ],
  CommissionEarning: [
    ['employeeId', T], ['ruleId', T], ['orderId', T], ['amount', DEC10],
    ['status', '"LedgerStatus"'], ['payslipId', T], ['createdAt', TS],
  ],
  CommissionReversal: [
    ['commissionEarningId', T], ['amount', DEC10], ['reason', T],
    ['refundedAmount', DEC10], ['reversedAt', TS], ['reversedById', T],
  ],
  CourierSettlementInvoice: [
    ['displayId', T], ['courier', T], ['provider', T],
    ['credentialSetId', T], ['invoiceNo', T], ['invoiceDate', TS],
    ['rowCount', 'INTEGER'], ['effectiveTotals', 'JSONB'],
    ['isRevision', 'BOOLEAN'], ['state', '"CourierSettlementInvoiceState"'],
    ['finalizedAt', TS], ['createdAt', TS],
    ['accountingStatus', '"CourierSettlementAccountingStatus"'],
  ],
  CourierSettlementRow: [
    ['invoiceId', T], ['rowNumber', 'INTEGER'],
    ['rowClass', '"CourierSettlementRowClass"'], ['orderId', T],
    ['credentialSetId', T], ['identifier', T], ['matchMethod', T],
    ['effectiveCollected', DEC], ['effectiveCharges', DEC],
    ['effectiveNet', DEC], ['supersededByRowId', T],
  ],
  CourierSettlementException: [
    ['invoiceId', T], ['rowId', T], ['orderId', T], ['dispatchId', T],
    ['ruleId', T], ['severity', T], ['status', T], ['blocked', 'BOOLEAN'],
    ['message', T], ['context', 'JSONB'], ['resolvedAt', TS],
    ['resolvedBy', T], ['createdAt', TS], ['updatedAt', TS],
  ],
  CourierSettlementAdjustment: [
    ['invoiceId', T], ['rowId', T], ['orderId', T],
    ['adjustmentClass', T], ['field', T], ['originalValue', T],
    ['adjustedValue', T], ['difference', DEC], ['reason', T],
    ['counterpart', T], ['userId', T], ['journalEntryId', T],
    ['createdAt', TS], ['reversalOfId', T], ['reversedById', T],
  ],
  CourierSettlementActivity: [
    ['invoiceId', T], ['action', '"CourierSettlementActivityAction"'],
    ['actor', T], ['timestamp', TS], ['detail', 'JSONB'], ['dedupeKey', T],
  ],
  CourierSettlementColumnAlias: [
    ['courier', T], ['sourceHeader', T], ['normalizedHeader', T],
    ['field', T], ['confidence', 'DECIMAL(5,2)'],
    ['origin', '"CourierSettlementAliasOrigin"'],
    ['ambiguityCount', 'INTEGER'], ['active', 'BOOLEAN'], ['createdBy', T],
    ['lastUsedAt', TS], ['createdAt', TS], ['updatedAt', TS],
  ],
  CourierSettlementFinalizationSnapshot: [
    ['invoiceId', T], ['version', 'INTEGER'], ['takenAt', TS],
    ['takenById', T], ['journalEntryId', T], ['reason', T],
    ['totals', 'JSONB'], ['rows', 'JSONB'],
  ],
  CourierSettlementFinanceRule: [
    ['courier', T], ['format', T], ['netRule', T],
    ['chargeComponents', 'JSONB'], ['residualThreshold', 'DECIMAL(12,2)'],
    ['tolerance', 'DECIMAL(12,2)'], ['identifierOrder', 'JSONB'],
    ['isPrecedence', 'INTEGER'], ['version', 'INTEGER'], ['note', T],
    ['approved', 'BOOLEAN'], ['approvedById', T], ['approvedAt', TS],
    ['createdAt', TS], ['updatedAt', TS],
  ],
  CourierSettlementFinanceRuleVersion: [
    ['ruleId', T], ['version', 'INTEGER'], ['snapshot', 'JSONB'],
    ['approvedById', T], ['approvedAt', TS], ['createdAt', TS],
  ],
};

const ENUMS = `
CREATE TYPE "EmploymentHistoryField" AS ENUM ('status','department','designation','reporting_manager','employment_type','weekly_off','shift','personalInformation','employmentInformation','bankAccount');
CREATE TYPE "CommissionAmountType" AS ENUM ('fixed','percent');
CREATE TYPE "LedgerStatus" AS ENUM ('draft','approved','paid');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID');
CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TYPE "CourierSettlementInvoiceState" AS ENUM ('UPLOADED','ANALYZED','MAPPING_REQUIRED','IMPORTING','READY_FOR_REVIEW','REVIEW_REQUIRED','ISSUE_FOUND','FINALIZING','FINALIZED_PENDING_ACCOUNTING','ACCOUNTING_POSTED','ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED','ACCOUNTING_FAILED','ADJUSTED','RECONCILED','DISCARDED','SUPERSEDED_BY_REVISION');
CREATE TYPE "CourierSettlementAccountingStatus" AS ENUM ('PENDING','POSTED','SKIPPED_ACCOUNTING_DISABLED','FAILED');
CREATE TYPE "CourierSettlementRowClass" AS ENUM ('DATA','SUMMARY','FOOTER','UNKNOWN');
CREATE TYPE "CourierSettlementActivityAction" AS ENUM ('IMPORTED','MAPPED','MATCHED','FINALIZED','SNAPSHOT_TAKEN','POSTED_ACCOUNTING','ACCOUNTING_REPAIRED','ADJUSTED','REVISED','REVISION_LINKED','SUPERSEDED_BY_REVISION','EFFECTIVE_STATE_CHANGED','ACKNOWLEDGED','DISCARDED');
CREATE TYPE "CourierSettlementAliasOrigin" AS ENUM ('SYSTEM','LEARNED','MANUAL');
`;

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
${ENUMS}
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
let rawPool: Pool;
let hr: HrScheduleDrizzleRepository;
let cs: CourierSettlementDrizzleRepository;
let comm: CommissionsDrizzleRepository;

const config = (connectionString: string): DatabaseConfig => ({
  enabled: true, connectionString, poolMax: 4,
  idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
  statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 60_000,
  applicationName: 'ecomate-golden-packet16a',
});
// Decimal -> toFixed(2): proves exact 2dp money value (Prisma.Decimal
// JSON would normalise '15.00' to '15', hiding scale); Date -> ISO.
const json = (v: unknown): any => {
  if (Decimal.isDecimal(v)) return v.toFixed(2);
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(json);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined)
        .map(([k, x]) => [k, json(x)]),
    );
  }
  return v;
};
const sortBy = <T,>(rows: T[], key: (r: T) => string): T[] =>
  [...rows].sort((x, y) => key(x).localeCompare(key(y)));
const displaysObj = (m: Map<string, unknown>) =>
  Object.fromEntries([...m.entries()].sort(([x], [y]) => x.localeCompare(y)));

const JSON_COLS = new Set([
  'nextStatuses', 'effectiveTotals', 'context', 'detail', 'totals', 'rows',
  'chargeComponents', 'identifierOrder', 'snapshot',
]);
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
          JSON_COLS.has(c) && row[c] !== null
            ? JSON.stringify(row[c])
            : row[c]),
      );
    }
  });
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet16a] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(schemaSql());
  } finally {
    await owner.end().catch(() => undefined);
  }
  db = new DatabaseService({ config: config(golden.appUrl) });
  rawPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  rawPool.on('error', () => undefined);
  hr = new HrScheduleDrizzleRepository(db);
  cs = new CourierSettlementDrizzleRepository(db);
  comm = new CommissionsDrizzleRepository(db);

  // ── shared people / statuses ──────────────────────────────────
  await seed(A, 'Department', [{ id: 'dept-a', name: 'Sales' }]);
  await seed(B, 'Department', [{ id: 'dept-b', name: 'Sales' }]);
  await seed(A, 'Employee', [
    { id: 'emp-a1', employeeId: 'EMP-001', betterAuthUserId: 'central-a1', departmentId: 'dept-a', profilePictureUrl: 'https://x/a1.png' },
    { id: 'emp-a2', employeeId: 'EMP-002', betterAuthUserId: 'central-a2', departmentId: null, profilePictureUrl: null },
    { id: 'emp-a3', employeeId: 'EMP-003', betterAuthUserId: 'central-a3', departmentId: 'dept-a', profilePictureUrl: null },
  ]);
  await seed(B, 'Employee', [
    { id: 'emp-b1', employeeId: 'EMP-001', betterAuthUserId: 'central-a1', departmentId: 'dept-b', profilePictureUrl: 'https://x/B-SECRET.png' },
  ]);
  await seed(A, 'User', [
    { id: 'user-a1', firstName: 'আরিফ', lastName: 'হোসেন', betterAuthUserId: 'central-a1', email: 'arif@a.test' },
    { id: 'user-a2', firstName: 'Sara', lastName: '', betterAuthUserId: 'central-a2', email: 'sara@a.test' },
  ]);
  await seed(B, 'User', [
    { id: 'user-b1', firstName: 'B-SECRET', lastName: 'Trap', betterAuthUserId: 'central-a1', email: 'b@b.test' },
  ]);
  const status = (id: string, name: string, sortOrder: number, color = '#111111') => ({
    id, name, color, nextStatuses: [], isInitial: false, isFinal: false,
    sortOrder, createdAt: W('2026-12-01'),
  });
  await seed(A, 'OrderStatus', [
    status('st-pending', 'Pending', 0),
    status('st-delivered', 'Delivered', 1, '#222222'),
    status('st-confirmed', 'Confirmed', 2),
    status('st-returned', 'Returned', 2, '#333333'),
    status('st-cancelled', 'Cancelled', 9),
  ]);
  await seed(B, 'OrderStatus', [status('st-b-confirmed', 'Confirmed', 1, '#B00000')]);

  // ── hr-schedule ───────────────────────────────────────────────
  await seed(A, 'WeeklyOff', [
    { id: 'wo-a1', employeeId: 'emp-a1', dayOfWeek: 5, effectiveTo: null, note: 'শুক্রবার' },
    { id: 'wo-a2', employeeId: 'emp-a1', dayOfWeek: 5, effectiveTo: null, note: null },
    { id: 'wo-a3', employeeId: 'emp-a1', dayOfWeek: 6, effectiveTo: null, note: null },
    { id: 'wo-a4', employeeId: 'emp-a1', dayOfWeek: 1, effectiveTo: W('2026-12-01'), note: 'old-note' },
    { id: 'wo-a5', employeeId: 'emp-a2', dayOfWeek: 0, effectiveTo: null, note: 'Sunday' },
  ]);
  await seed(B, 'WeeklyOff', [
    { id: 'wo-b1', employeeId: 'emp-a1', dayOfWeek: 2, effectiveTo: null, note: 'B-SECRET' },
  ]);
  await seed(A, 'EmploymentHistory', [
    { id: 'hist-a1', employeeId: 'emp-a1', field: 'weekly_off', oldValue: '[1]', newValue: '[5,6]', effectiveFrom: W('2026-12-02'), changedById: 'user-a1' },
    { id: 'hist-a2', employeeId: 'emp-a1', field: 'status', oldValue: 'probation', newValue: null, effectiveFrom: W('2026-12-03'), changedById: null },
    // changedBy points at tenant B's profile: must read as null.
    { id: 'hist-a3', employeeId: 'emp-a1', field: 'department', oldValue: null, newValue: 'Sales', effectiveFrom: W('2026-12-03'), changedById: 'user-b1' },
  ]);
  await seed(B, 'EmploymentHistory', [
    { id: 'hist-b1', employeeId: 'emp-a1', field: 'status', oldValue: 'B-SECRET', newValue: null, effectiveFrom: W('2026-12-04'), changedById: 'user-b1' },
  ]);

  // ── orders / payments / dispatches ────────────────────────────
  const order = (id: string, over: Record<string, unknown> = {}) => ({
    id, displayId: `ORD-${id.slice(4).toUpperCase()}`, statusId: 'st-confirmed',
    subtotal: '100.00', shippingCharge: '0.00', total: '100.00',
    courierStatus: null, paymentOptionType: 'CASH_ON_DELIVERY',
    trashedAt: null, ...over,
  });
  await seed(A, 'Order', [
    order('ord-a1', { statusId: 'st-delivered', subtotal: '950.00', shippingCharge: '60.00', total: '1010.00', courierStatus: 'delivered' }),
    order('ord-a2', { subtotal: '500.00', shippingCharge: '50.00', total: '550.00' }),
    order('ord-a3', { statusId: 'st-cancelled', subtotal: '2000.00', shippingCharge: '120.20', total: '2120.20' }),
    order('ord-a4', { statusId: 'st-delivered', subtotal: '254.50', shippingCharge: '45.50', total: '300.00', courierStatus: 'returned' }),
    order('ord-a5', { statusId: 'st-pending', subtotal: '700.00', total: '700.00', paymentOptionType: 'FULL_PAYMENT' }),
    // statusId points at tenant B's status: status must read null,
    // and the NOT-Cancelled balances filter must keep the order.
    order('ord-a6', { statusId: 'st-b-confirmed', subtotal: '400.00', total: '400.00' }),
    order('ord-a7', { subtotal: '800.00', total: '800.00', trashedAt: W('2026-12-06') }),
  ]);
  await seed(B, 'Order', [
    order('ord-b1', { displayId: 'ORD-A1', statusId: 'st-b-confirmed', total: '9999.00', shippingCharge: '999.00' }),
  ]);
  await seed(A, 'Payment', [
    { id: 'pay-a1', orderId: 'ord-a1', amount: '100.00', status: 'PAID', appliedCreditAmount: null, gatewayCode: 'bkash' },
    { id: 'pay-a2', orderId: 'ord-a1', amount: '940.00', status: 'PAID', appliedCreditAmount: '0.00', gatewayCode: 'courier_settlement' },
    { id: 'pay-a3', orderId: 'ord-a2', amount: '50.00', status: 'PENDING', appliedCreditAmount: null, gatewayCode: 'cash' },
  ]);
  await seed(B, 'Payment', [
    { id: 'pay-b1', orderId: 'ord-a1', amount: '555.00', status: 'PAID', appliedCreditAmount: null, gatewayCode: 'bkash' },
  ]);
  await seed(A, 'Dispatch', [
    { id: 'disp-a1', orderId: 'ord-a1', courier: 'pathao', credentialSetId: null },
    { id: 'disp-a2', orderId: 'ord-a2', courier: 'steadfast', credentialSetId: 'cred-1' },
    { id: 'disp-a3', orderId: 'ord-a6', courier: 'pathao', credentialSetId: 'cred-1' },
  ]);
  await seed(B, 'Dispatch', [
    { id: 'disp-b1', orderId: 'ord-a4', courier: 'redx', credentialSetId: null },
  ]);

  // ── courier settlement ────────────────────────────────────────
  const invoice = (id: string, over: Record<string, unknown> = {}) => ({
    id, displayId: `CS-${id.slice(4).toUpperCase()}`, courier: 'pathao',
    provider: null, credentialSetId: null, invoiceNo: null,
    invoiceDate: W('2026-12-01'), rowCount: 0, effectiveTotals: null,
    isRevision: false, state: 'READY_FOR_REVIEW', finalizedAt: null,
    createdAt: W('2026-12-02'), accountingStatus: 'PENDING', ...over,
  });
  await seed(A, 'CourierSettlementInvoice', [
    invoice('inv-a1', {
      invoiceNo: 'INV-100', rowCount: 4, state: 'ACCOUNTING_POSTED',
      accountingStatus: 'POSTED', finalizedAt: W('2026-12-05'),
      effectiveTotals: { collected: 1000, charges: 110, net: 890 },
    }),
    invoice('inv-a2', {
      courier: 'steadfast', provider: 'steadfast', credentialSetId: 'cred-1',
      invoiceNo: 'inv-200', invoiceDate: W('2026-12-03'), rowCount: 2,
      createdAt: W('2026-12-03'),
    }),
    // createdAt tie with inv-a2 -> id ASC tiebreaker in DESC list.
    invoice('inv-a3', {
      credentialSetId: 'cred-1', invoiceDate: W('2026-12-04'),
      state: 'ANALYZED', createdAt: W('2026-12-03'),
    }),
    invoice('inv-a4', {
      courier: 'redx', invoiceNo: 'INV-400', invoiceDate: W('2026-11-15'),
      rowCount: 1, state: 'ADJUSTED', accountingStatus: 'POSTED',
      finalizedAt: W('2026-11-20'), createdAt: W('2026-11-16'),
    }),
  ]);
  // inv-a4 effectiveTotals = JSON-null (not SQL NULL).
  await db.withTenant(A, async (tx) => {
    await tx.query(
      `UPDATE "CourierSettlementInvoice" SET "effectiveTotals" = 'null'::jsonb WHERE id = $1`,
      ['inv-a4'],
    );
  });
  await seed(B, 'CourierSettlementInvoice', [
    invoice('inv-b1', {
      displayId: 'CS-A1', invoiceNo: 'INV-100', state: 'ACCOUNTING_POSTED',
      accountingStatus: 'POSTED', finalizedAt: W('2026-12-05'),
      effectiveTotals: { secret: 'B-SECRET' },
    }),
  ]);
  const srow = (id: string, over: Record<string, unknown> = {}) => ({
    id, invoiceId: 'inv-a1', rowNumber: 1, rowClass: 'DATA', orderId: null,
    credentialSetId: null, identifier: null, matchMethod: 'BY_CONSIGNMENT',
    effectiveCollected: '0.00', effectiveCharges: '0.00',
    effectiveNet: '0.00', supersededByRowId: null, ...over,
  });
  await seed(A, 'CourierSettlementRow', [
    srow('r-a1', { orderId: 'ord-a1', identifier: 'C1', effectiveCollected: '1000.00', effectiveCharges: '60.00', effectiveNet: '940.00' }),
    srow('r-a2', { rowNumber: 2, orderId: 'ord-a2', identifier: 'C2', effectiveCharges: '50.00', effectiveNet: '-50.00' }),
    srow('r-a3', { rowNumber: 3, rowClass: 'SUMMARY', effectiveCollected: '9999.00', effectiveCharges: '9999.00', effectiveNet: '9999.00' }),
    srow('r-a4', { rowNumber: 4, orderId: 'ord-a1', effectiveCollected: '500.00', effectiveCharges: '30.00', effectiveNet: '470.00', supersededByRowId: 'r-a1' }),
    srow('r-a5', { invoiceId: 'inv-a2', orderId: 'ord-a3', credentialSetId: 'cred-1', identifier: 'C5', effectiveCollected: '2000.10', effectiveCharges: '120.20', effectiveNet: '1879.90' }),
    srow('r-a6', { invoiceId: 'inv-a2', rowNumber: 2, orderId: 'ord-a3', credentialSetId: 'cred-1', identifier: 'C6' }),
    srow('r-a7', { invoiceId: 'inv-a4', orderId: 'ord-a4', identifier: 'C7', effectiveCollected: '300.00', effectiveCharges: '45.50', effectiveNet: '254.50' }),
  ]);
  await seed(B, 'CourierSettlementRow', [
    srow('r-b1', { invoiceId: 'inv-b1', orderId: 'ord-a1', effectiveCollected: '7777.00', effectiveCharges: '777.00', effectiveNet: '7000.00' }),
    // B row pointing at A's invoice: invisible to A aggregates.
    srow('r-b2', { invoiceId: 'inv-a1', rowNumber: 9, orderId: 'ord-a1', effectiveCollected: '8888.00', effectiveCharges: '888.00', effectiveNet: '8000.00' }),
  ]);
  const exception = (id: string, over: Record<string, unknown> = {}) => ({
    id, invoiceId: 'inv-a1', rowId: null, orderId: null, dispatchId: null,
    ruleId: 'RULE', severity: 'yellow', status: 'open', blocked: false,
    message: null, context: null, resolvedAt: null, resolvedBy: null,
    createdAt: W('2026-12-02'), updatedAt: W('2026-12-02'), ...over,
  });
  await seed(A, 'CourierSettlementException', [
    exception('ex-a1', { rowId: 'r-a1', orderId: 'ord-a1', ruleId: 'NO_MATCH', severity: 'red', blocked: true, message: 'মিল পাওয়া যায়নি', context: { amount: 1000 } }),
    exception('ex-a2', { dispatchId: 'disp-a1', ruleId: 'AMOUNT_DIFF' }),
    exception('ex-a3', {
      invoiceId: 'inv-a2', rowId: 'r-a5', ruleId: 'CHARGE_DIFF',
      severity: 'red', status: 'acknowledged', message: 'charge differs',
      createdAt: W('2026-12-01'), resolvedAt: W('2026-12-03'),
      resolvedBy: 'user-a1', updatedAt: W('2026-12-03'),
    }),
    exception('ex-a4', {
      invoiceId: 'inv-a2', rowId: 'r-a6', ruleId: 'ZERO_NET',
      status: 'resolved', createdAt: W('2026-12-04'),
      resolvedAt: W('2026-12-04'), resolvedBy: 'user-a2',
      updatedAt: W('2026-12-04'),
    }),
    // Cross-tenant parent refs: invoice/row must read as null.
    exception('ex-a5', {
      invoiceId: 'inv-b1', rowId: 'r-b1', ruleId: 'ORPHAN',
      severity: 'red', createdAt: W('2026-12-05'),
      updatedAt: W('2026-12-05'),
    }),
  ]);
  // ex-a3 context = JSON-null.
  await db.withTenant(A, async (tx) => {
    await tx.query(
      `UPDATE "CourierSettlementException" SET context = 'null'::jsonb WHERE id = $1`,
      ['ex-a3'],
    );
  });
  await seed(B, 'CourierSettlementException', [
    exception('ex-b1', { invoiceId: 'inv-a1', severity: 'red', message: 'B-SECRET' }),
  ]);
  await seed(A, 'CourierSettlementActivity', [
    { id: 'act-a2', invoiceId: 'inv-a1', action: 'MATCHED', actor: null, timestamp: W('2026-12-02'), detail: null, dedupeKey: null },
    { id: 'act-a1', invoiceId: 'inv-a1', action: 'IMPORTED', actor: 'user-a1', timestamp: W('2026-12-02'), detail: { rows: 4 }, dedupeKey: 'dk-1' },
    { id: 'act-a3', invoiceId: 'inv-a2', action: 'IMPORTED', actor: 'user-a2', timestamp: W('2026-12-03'), detail: {}, dedupeKey: 'dk-2' },
  ]);
  await seed(B, 'CourierSettlementActivity', [
    { id: 'act-b1', invoiceId: 'inv-a1', action: 'IMPORTED', actor: 'B-SECRET', timestamp: W('2026-12-01'), detail: null, dedupeKey: 'dk-1' },
  ]);
  const adjustment = (id: string, over: Record<string, unknown> = {}) => ({
    id, invoiceId: 'inv-a1', rowId: 'r-a1', orderId: 'ord-a1',
    adjustmentClass: 'CHARGE', field: 'effectiveCharges',
    originalValue: '60.00', adjustedValue: '49.50', difference: '-10.50',
    reason: 'courier corrected', counterpart: null, userId: 'user-a1',
    journalEntryId: null, createdAt: W('2026-12-03'),
    reversalOfId: null, reversedById: null, ...over,
  });
  await seed(A, 'CourierSettlementAdjustment', [
    adjustment('adj-a1'),
    adjustment('adj-a2', {
      rowId: null, orderId: null, adjustmentClass: 'REVERSAL',
      originalValue: null, adjustedValue: null, difference: null,
      reason: null, reversalOfId: 'adj-a1',
    }),
    adjustment('adj-a3', { invoiceId: 'inv-a2', rowId: 'r-a5', orderId: 'ord-a3', difference: '0.00', createdAt: W('2026-12-04') }),
  ]);
  await seed(B, 'CourierSettlementAdjustment', [
    adjustment('adj-b1', { reason: 'B-SECRET', difference: '999.00' }),
  ]);
  const alias = (id: string, over: Record<string, unknown> = {}) => ({
    id, courier: 'pathao', sourceHeader: 'Amount', normalizedHeader: 'amount',
    field: 'collected', confidence: '0.90', origin: 'LEARNED',
    ambiguityCount: 0, active: true, createdBy: 'user-a1',
    lastUsedAt: W('2026-12-02'), createdAt: W('2026-12-01'),
    updatedAt: W('2026-12-02'), ...over,
  });
  await seed(A, 'CourierSettlementColumnAlias', [
    alias('al-a2', { sourceHeader: 'Charge', normalizedHeader: 'charge', field: 'charges', confidence: '0.50', ambiguityCount: 2, active: false, lastUsedAt: null }),
    alias('al-a1'),
    alias('al-a3', { courier: 'steadfast', confidence: '1.00', origin: 'SYSTEM', createdBy: null }),
  ]);
  await seed(B, 'CourierSettlementColumnAlias', [alias('al-b1', { createdBy: 'B-SECRET' })]);
  await seed(A, 'CourierSettlementFinalizationSnapshot', [
    { id: 'snap-a1', invoiceId: 'inv-a1', version: 1, takenAt: W('2026-12-05'), takenById: 'user-a1', journalEntryId: 'je-1', reason: 'finalize', totals: { collected: 1000 }, rows: [{ rowNumber: 1 }] },
    { id: 'snap-a2', invoiceId: 'inv-a1', version: 2, takenAt: W('2026-12-06'), takenById: null, journalEntryId: null, reason: null, totals: { collected: 990 }, rows: [] },
  ]);
  await seed(B, 'CourierSettlementFinalizationSnapshot', [
    { id: 'snap-b1', invoiceId: 'inv-a1', version: 99, takenAt: W('2026-12-07'), takenById: 'B-SECRET', journalEntryId: null, reason: 'B-SECRET', totals: {}, rows: [] },
  ]);
  const finRule = (id: string, over: Record<string, unknown> = {}) => ({
    id, courier: 'pathao', format: 'csv', netRule: 'collected-charges',
    chargeComponents: [{ field: 'charge' }], residualThreshold: '100.00',
    tolerance: '1.00', identifierOrder: ['consignment'], isPrecedence: 0,
    version: 1, note: null, approved: true, approvedById: 'user-a1',
    approvedAt: W('2026-12-01'), createdAt: W('2026-12-01'),
    updatedAt: W('2026-12-01'), ...over,
  });
  await seed(A, 'CourierSettlementFinanceRule', [
    finRule('fr-a1', { version: 2 }),
    // format NULL sorts after 'csv' (ASC NULLS LAST, Prisma/PG default).
    finRule('fr-a2', { format: null, approved: false, approvedById: null, approvedAt: null, note: 'draft rule' }),
    finRule('fr-a3', { courier: 'carrybee', format: 'xlsx', residualThreshold: '0.00', tolerance: '0.50' }),
  ]);
  await seed(B, 'CourierSettlementFinanceRule', [finRule('fr-b1', { note: 'B-SECRET' })]);
  await seed(A, 'CourierSettlementFinanceRuleVersion', [
    { id: 'frv-a2', ruleId: 'fr-a1', version: 2, snapshot: { v: 2 }, approvedById: null, approvedAt: null, createdAt: W('2026-12-02') },
    { id: 'frv-a1', ruleId: 'fr-a1', version: 1, snapshot: { v: 1 }, approvedById: 'user-a1', approvedAt: W('2026-12-01'), createdAt: W('2026-12-01') },
  ]);
  await seed(B, 'CourierSettlementFinanceRuleVersion', [
    { id: 'frv-b1', ruleId: 'fr-a1', version: 99, snapshot: { secret: 'B-SECRET' }, approvedById: null, approvedAt: null, createdAt: W('2026-12-03') },
  ]);

  // ── commissions ───────────────────────────────────────────────
  const ruleV2 = (id: string, over: Record<string, unknown> = {}) => ({
    id, employeeId: 'emp-a1', name: null, purpose: 'Confirmed',
    amountType: 'fixed', amount: '50.00', valueBasis: 'order_total',
    minOrderAmount: null, capPerOrder: null, minimumCount: null,
    thresholdPeriod: null, effectiveFrom: null, effectiveTo: null,
    isActive: true, createdById: 'user-a1', createdAt: W('2026-12-01'),
    updatedAt: W('2026-12-01'), ...over,
  });
  await seed(A, 'CommissionRuleV2', [
    ruleV2('rule-a1', { name: 'Confirmed bonus', minOrderAmount: '500.00', effectiveFrom: W('2026-12-01'), updatedAt: W('2026-12-02') }),
    ruleV2('rule-a2', {
      purpose: 'Delivered', amountType: 'percent', amount: '2.50',
      capPerOrder: '100.00', minimumCount: 3, thresholdPeriod: 'monthly',
      effectiveTo: W('2026-12-31'), isActive: false,
      createdAt: W('2026-12-02'), updatedAt: W('2026-12-02'),
    }),
    ruleV2('rule-a3', { employeeId: 'emp-a2', amount: '30.00' }),
    // Employee belongs to tenant B: employee must read as null.
    ruleV2('rule-a4', { employeeId: 'emp-b1', purpose: 'Returned', amount: '10.00', createdAt: W('2026-12-03'), updatedAt: W('2026-12-03') }),
  ]);
  await seed(B, 'CommissionRuleV2', [ruleV2('rule-b1', { amount: '999.00', name: 'B-SECRET' })]);
  const transition = (id: string, over: Record<string, unknown> = {}) => ({
    id, fromStatus: 'Pending', toStatus: 'Confirmed', actorUserId: 'user-a1',
    occurredAt: W('2026-12-02'), isFirstForStatus: true, ...over,
  });
  await seed(A, 'OrderStatusTransition', [
    transition('tr-a1'),
    transition('tr-a2', { fromStatus: null, toStatus: 'Delivered', actorUserId: null, occurredAt: W('2026-12-03'), isFirstForStatus: false }),
    transition('tr-a3', { occurredAt: W('2026-12-03') }),
    transition('tr-a4', { occurredAt: W('2026-11-15') }),
    transition('tr-a5', { occurredAt: W('2026-12-03') }),
  ]);
  await seed(B, 'OrderStatusTransition', [transition('tr-b1', { actorUserId: 'B-SECRET' })]);
  const ledger = (id: string, over: Record<string, unknown> = {}) => ({
    id, employeeId: 'emp-a1', orderId: 'ord-a1', ruleId: 'rule-a1',
    purpose: 'Confirmed', transitionId: 'tr-a1',
    qualifiedAt: W('2026-12-02'), amountType: 'fixed', ruleAmount: '50.00',
    valueBasis: 'order_total', sourceAmount: '1010.00', amount: '50.00',
    capApplied: false, minimumCount: null, thresholdPeriod: null,
    countAtQualification: null, periodKey: '2026-12', status: 'approved',
    payslipId: null, createdAt: W('2026-12-02'), ...over,
  });
  await seed(A, 'CommissionLedgerV2', [
    ledger('led-a1'),
    ledger('led-a2', {
      orderId: 'ord-a2', ruleId: 'rule-a2', purpose: 'Delivered',
      transitionId: 'tr-a2', qualifiedAt: W('2026-12-03'),
      amountType: 'percent', ruleAmount: '2.50', sourceAmount: '550.00',
      amount: '13.75', minimumCount: 3, thresholdPeriod: 'monthly',
      countAtQualification: 3, status: 'paid', payslipId: 'slip-1',
      createdAt: W('2026-12-03'),
    }),
    ledger('led-a3', {
      employeeId: 'emp-a2', orderId: 'ord-a4', ruleId: 'rule-a3',
      transitionId: 'tr-a3', qualifiedAt: W('2026-12-03'),
      ruleAmount: '30.00', sourceAmount: '300.00', amount: '30.00',
      createdAt: W('2026-12-03'),
    }),
    ledger('led-a4', {
      employeeId: 'emp-a3', orderId: 'ord-a6', ruleId: 'rule-a3',
      transitionId: 'tr-a4', qualifiedAt: W('2026-11-15'),
      ruleAmount: '30.00', sourceAmount: '400.00', amount: '30.00',
      periodKey: '2026-11', status: 'draft', createdAt: W('2026-11-15'),
    }),
    // Zero amount, qualifiedAt tie with led-a2/led-a3.
    ledger('led-a5', {
      orderId: 'ord-a6', transitionId: 'tr-a5',
      qualifiedAt: W('2026-12-03'), sourceAmount: '400.00', amount: '0.00',
      payslipId: 'slip-1', createdAt: W('2026-12-03'),
    }),
  ]);
  await seed(B, 'CommissionLedgerV2', [
    ledger('led-b1', { amount: '999.00', payslipId: 'slip-1' }),
  ]);
  await seed(A, 'CommissionReversalV2', [
    { id: 'rev2-a1', ledgerId: 'led-a1', amount: '20.00', refundedAmount: '400.00', reason: 'partial refund', reversedAt: W('2026-12-04') },
    { id: 'rev2-a2', ledgerId: 'led-a1', amount: '5.00', refundedAmount: null, reason: 'adjustment', reversedAt: W('2026-12-05') },
  ]);
  await seed(B, 'CommissionReversalV2', [
    { id: 'rev2-b1', ledgerId: 'led-a1', amount: '999.00', refundedAmount: null, reason: 'B-SECRET', reversedAt: W('2026-12-04') },
  ]);
  const legacyRule = (id: string, over: Record<string, unknown> = {}) => ({
    id, employeeId: 'emp-a1', triggerStatusId: 'st-confirmed',
    amountType: 'fixed', amount: '40.00', valueBasis: 'order_total',
    minOrderAmount: '100.00', capPerOrder: null, isActive: true,
    createdById: 'user-a1', createdAt: W('2026-12-02'),
    updatedAt: W('2026-12-02'), ...over,
  });
  await seed(A, 'CommissionRule', [
    legacyRule('lrule-a1'),
    legacyRule('lrule-a2', {
      employeeId: 'emp-a2', triggerStatusId: null, amountType: 'percent',
      amount: '1.50', minOrderAmount: null, capPerOrder: '25.00',
      isActive: false, createdAt: W('2026-12-03'), updatedAt: W('2026-12-03'),
    }),
    // Trigger status belongs to tenant B: triggerStatus reads null.
    legacyRule('lrule-a3', {
      triggerStatusId: 'st-b-confirmed', amount: '15.00',
      createdAt: W('2026-12-03'), updatedAt: W('2026-12-03'),
    }),
  ]);
  await seed(B, 'CommissionRule', [legacyRule('lrule-b1', { amount: '999.00' })]);
  const earning = (id: string, over: Record<string, unknown> = {}) => ({
    id, employeeId: 'emp-a1', ruleId: 'lrule-a1', orderId: 'ord-a1',
    amount: '40.00', status: 'approved', payslipId: null,
    createdAt: W('2026-12-02'), ...over,
  });
  await seed(A, 'CommissionEarning', [
    earning('earn-a1'),
    earning('earn-a2', { orderId: 'ord-a2', status: 'paid', payslipId: 'slip-1', createdAt: W('2026-12-03') }),
    earning('earn-a3', { employeeId: 'emp-a2', ruleId: 'lrule-a2', orderId: 'ord-a4', amount: '4.50', createdAt: W('2026-12-03') }),
    // Rule + order belong to tenant B: both read as null.
    earning('earn-a4', { ruleId: 'lrule-b1', orderId: 'ord-b1', amount: '10.00', createdAt: W('2026-12-01') }),
  ]);
  await seed(B, 'CommissionEarning', [earning('earn-b1', { amount: '999.00' })]);
  await seed(A, 'CommissionReversal', [
    { id: 'lrev-a1', commissionEarningId: 'earn-a1', amount: '15.00', reason: 'refund', refundedAmount: '375.00', reversedAt: W('2026-12-04'), reversedById: 'user-a1' },
    { id: 'lrev-a2', commissionEarningId: 'earn-a2', amount: '40.00', reason: 'full refund', refundedAmount: null, reversedAt: W('2026-12-05'), reversedById: null },
  ]);
  await seed(B, 'CommissionReversal', [
    { id: 'lrev-b1', commissionEarningId: 'earn-a1', amount: '999.00', reason: 'B-SECRET', refundedAmount: null, reversedAt: W('2026-12-04'), reversedById: 'user-b1' },
  ]);
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await rawPool?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('packet16a hr-schedule golden', () => {
  it('getScheduleRows zero-diff (open only, duplicate day, Bangla note) + isolation', async () => {
    const rows = await hr.getScheduleRows(A, 'emp-a1');
    // No orderBy on either path: compare as a sorted set.
    assertZeroDiff('scheduleRows', sortBy([
      { dayOfWeek: 5, note: 'শুক্রবার' },
      { dayOfWeek: 5, note: null },
      { dayOfWeek: 6, note: null },
    ], (r) => `${r.dayOfWeek}:${r.note}`),
    sortBy(rows ?? [], (r) => `${r.dayOfWeek}:${r.note}`));
    expect(JSON.stringify(rows)).not.toContain('B-SECRET');
    expect(await hr.getScheduleRows(A, 'emp-b1')).toBeNull();
    expect(await hr.getScheduleRows(A, 'nobody')).toBeNull();
    expect(await hr.getScheduleRows(C, 'emp-a1')).toBeNull();
  });

  it('getHistoryPage zero-diff: effectiveFrom DESC + id tie, changedBy join, cross-tenant profile null', async () => {
    const page1 = await hr.getHistoryPage(A, 'emp-a1', 1, 2);
    expect(page1?.total).toBe(3);
    assertZeroDiff('history page1', [
      {
        id: 'hist-a2', field: 'status', oldValue: 'probation',
        newValue: null, effectiveFrom: D('2026-12-03'), changedBy: null,
      },
      {
        id: 'hist-a3', field: 'department', oldValue: null,
        newValue: 'Sales', effectiveFrom: D('2026-12-03'), changedBy: null,
      },
    ], json(page1?.data));
    const page2 = await hr.getHistoryPage(A, 'emp-a1', 2, 2);
    assertZeroDiff('history page2', [
      {
        id: 'hist-a1', field: 'weekly_off', oldValue: '[1]',
        newValue: '[5,6]', effectiveFrom: D('2026-12-02'),
        changedBy: { firstName: 'আরিফ', lastName: 'হোসেন' },
      },
    ], json(page2?.data));
    expect(await hr.getHistoryPage(A, 'emp-b1', 1, 20)).toBeNull();
    expect(await hr.getHistoryPage(C, 'emp-a1', 1, 20)).toBeNull();
  });
});

describe('packet16a courier-settlement golden', () => {
  it('listActivity/listAdjustments zero-diff: timestamp/createdAt ties id ASC, Decimal exact, B traps invisible', async () => {
    assertZeroDiff('activity', [
      { tenantId: A, id: 'act-a1', invoiceId: 'inv-a1', action: 'IMPORTED', actor: 'user-a1', timestamp: D('2026-12-02'), detail: { rows: 4 }, dedupeKey: 'dk-1' },
      { tenantId: A, id: 'act-a2', invoiceId: 'inv-a1', action: 'MATCHED', actor: null, timestamp: D('2026-12-02'), detail: null, dedupeKey: null },
    ], json(await cs.listActivity(A, 'inv-a1')));
    expect(await cs.listActivity(C, 'inv-a1')).toEqual([]);

    const adj = (over: Record<string, unknown>) => ({
      tenantId: A, id: 'adj-a1', invoiceId: 'inv-a1', rowId: 'r-a1',
      orderId: 'ord-a1', adjustmentClass: 'CHARGE',
      field: 'effectiveCharges', originalValue: '60.00',
      adjustedValue: '49.50', difference: '-10.50',
      reason: 'courier corrected', counterpart: null, userId: 'user-a1',
      journalEntryId: null, createdAt: D('2026-12-03'),
      reversalOfId: null, reversedById: null, ...over,
    });
    assertZeroDiff('adjustments', [
      adj({}),
      adj({
        id: 'adj-a2', rowId: null, orderId: null,
        adjustmentClass: 'REVERSAL', originalValue: null,
        adjustedValue: null, difference: null, reason: null,
        reversalOfId: 'adj-a1',
      }),
    ], json(await cs.listAdjustments(A, 'inv-a1')));
    expect(await cs.listAdjustments(C, 'inv-a1')).toEqual([]);
  });

  it('listAliases zero-diff: courier/sourceHeader order, confidence Decimal, filter', async () => {
    const alias = (over: Record<string, unknown>) => ({
      tenantId: A, id: 'al-a1', courier: 'pathao', sourceHeader: 'Amount',
      normalizedHeader: 'amount', field: 'collected', confidence: '0.90',
      origin: 'LEARNED', ambiguityCount: 0, active: true,
      createdBy: 'user-a1', lastUsedAt: D('2026-12-02'),
      createdAt: D('2026-12-01'), updatedAt: D('2026-12-02'), ...over,
    });
    assertZeroDiff('aliases', [
      alias({}),
      alias({
        id: 'al-a2', sourceHeader: 'Charge', normalizedHeader: 'charge',
        field: 'charges', confidence: '0.50', ambiguityCount: 2,
        active: false, lastUsedAt: null,
      }),
      alias({
        id: 'al-a3', courier: 'steadfast', confidence: '1.00',
        origin: 'SYSTEM', createdBy: null,
      }),
    ], json(await cs.listAliases(A)));
    expect((await cs.listAliases(A, 'steadfast')).map((r) => r.id))
      .toEqual(['al-a3']);
    expect(await cs.listAliases(C)).toEqual([]);
  });

  it('listExceptions zero-diff: severity/createdAt order, invoice+row joins, cross-tenant parents null, filters+take', async () => {
    const rows = await cs.listExceptions(A);
    assertZeroDiff('exceptions', [
      {
        id: 'ex-a3', invoiceId: 'inv-a2', rowId: 'r-a5', orderId: null,
        ruleId: 'CHARGE_DIFF', severity: 'red', blocked: false,
        status: 'acknowledged', message: 'charge differs', context: null,
        createdAt: D('2026-12-01'), resolvedAt: D('2026-12-03'),
        resolvedBy: 'user-a1',
        invoice: { displayId: 'CS-A2', courier: 'steadfast', state: 'READY_FOR_REVIEW', provider: 'steadfast' },
        row: { rowNumber: 1, identifier: 'C5', matchMethod: 'BY_CONSIGNMENT' },
      },
      {
        id: 'ex-a1', invoiceId: 'inv-a1', rowId: 'r-a1', orderId: 'ord-a1',
        ruleId: 'NO_MATCH', severity: 'red', blocked: true,
        status: 'open', message: 'মিল পাওয়া যায়নি', context: { amount: 1000 },
        createdAt: D('2026-12-02'), resolvedAt: null, resolvedBy: null,
        invoice: { displayId: 'CS-A1', courier: 'pathao', state: 'ACCOUNTING_POSTED', provider: null },
        row: { rowNumber: 1, identifier: 'C1', matchMethod: 'BY_CONSIGNMENT' },
      },
      {
        id: 'ex-a5', invoiceId: 'inv-b1', rowId: 'r-b1', orderId: null,
        ruleId: 'ORPHAN', severity: 'red', blocked: false, status: 'open',
        message: null, context: null, createdAt: D('2026-12-05'),
        resolvedAt: null, resolvedBy: null, invoice: null, row: null,
      },
      {
        id: 'ex-a2', invoiceId: 'inv-a1', rowId: null, orderId: null,
        ruleId: 'AMOUNT_DIFF', severity: 'yellow', blocked: false,
        status: 'open', message: null, context: null,
        createdAt: D('2026-12-02'), resolvedAt: null, resolvedBy: null,
        invoice: { displayId: 'CS-A1', courier: 'pathao', state: 'ACCOUNTING_POSTED', provider: null },
        row: null,
      },
      {
        id: 'ex-a4', invoiceId: 'inv-a2', rowId: 'r-a6', orderId: null,
        ruleId: 'ZERO_NET', severity: 'yellow', blocked: false,
        status: 'resolved', message: null, context: null,
        createdAt: D('2026-12-04'), resolvedAt: D('2026-12-04'),
        resolvedBy: 'user-a2',
        invoice: { displayId: 'CS-A2', courier: 'steadfast', state: 'READY_FOR_REVIEW', provider: 'steadfast' },
        row: { rowNumber: 2, identifier: 'C6', matchMethod: 'BY_CONSIGNMENT' },
      },
    ], json(rows));
    expect(JSON.stringify(rows)).not.toContain('B-SECRET');
    expect((await cs.listExceptions(A, 'inv-a1')).map((r) => r.id))
      .toEqual(['ex-a1', 'ex-a2']);
    expect((await cs.listExceptions(A, undefined, 'open', 500, 'red'))
      .map((r) => r.id)).toEqual(['ex-a1', 'ex-a5']);
    expect((await cs.listExceptions(A, undefined, undefined, 2))
      .map((r) => r.id)).toEqual(['ex-a3', 'ex-a1']);
    expect(await cs.listExceptions(C)).toEqual([]);
  });

  it('openExceptionsForInvoice full shape + listSnapshots version DESC', async () => {
    assertZeroDiff('openExceptions', [{
      tenantId: A, id: 'ex-a1', invoiceId: 'inv-a1', rowId: 'r-a1',
      orderId: 'ord-a1', dispatchId: null, ruleId: 'NO_MATCH',
      severity: 'red', status: 'open', blocked: true,
      message: 'মিল পাওয়া যায়নি', context: { amount: 1000 },
      resolvedAt: null, resolvedBy: null, createdAt: D('2026-12-02'),
      updatedAt: D('2026-12-02'),
    }, {
      tenantId: A, id: 'ex-a2', invoiceId: 'inv-a1', rowId: null,
      orderId: null, dispatchId: 'disp-a1', ruleId: 'AMOUNT_DIFF',
      severity: 'yellow', status: 'open', blocked: false,
      message: null, context: null,
      resolvedAt: null, resolvedBy: null, createdAt: D('2026-12-02'),
      updatedAt: D('2026-12-02'),
    }], json(await cs.openExceptionsForInvoice(A, 'inv-a1')));
    // A's own orphan exception is keyed to B's invoice id: Prisma
    // where {invoiceId, status:open} under tenant A returns it.
    expect((await cs.openExceptionsForInvoice(A, 'inv-b1')).map((r) => r.id))
      .toEqual(['ex-a5']);
    expect(await cs.openExceptionsForInvoice(C, 'inv-a1')).toEqual([]);

    assertZeroDiff('snapshots', [
      { tenantId: A, id: 'snap-a2', invoiceId: 'inv-a1', version: 2, takenAt: D('2026-12-06'), takenById: null, journalEntryId: null, reason: null, totals: { collected: 990 }, rows: [] },
      { tenantId: A, id: 'snap-a1', invoiceId: 'inv-a1', version: 1, takenAt: D('2026-12-05'), takenById: 'user-a1', journalEntryId: 'je-1', reason: 'finalize', totals: { collected: 1000 }, rows: [{ rowNumber: 1 }] },
    ], json(await cs.listSnapshots(A, 'inv-a1')));
    expect(await cs.listSnapshots(C, 'inv-a1')).toEqual([]);
  });

  it('effectiveRaw zero-diff: DATA/current sums, sign split, row counts, null negative', async () => {
    assertZeroDiff('effective inv-a1', {
      invoice: { state: 'ACCOUNTING_POSTED', accountingStatus: 'POSTED' },
      sums: {
        effectiveCollected: '1000.00', effectiveCharges: '110.00',
        effectiveNet: '890.00',
      },
      positiveNet: '940.00', negativeNet: '-50.00',
      currentRows: 3, supersededRows: 1,
    }, json(await cs.effectiveRaw(A, 'inv-a1')));
    assertZeroDiff('effective inv-a2', {
      invoice: { state: 'READY_FOR_REVIEW', accountingStatus: 'PENDING' },
      sums: {
        effectiveCollected: '2000.10', effectiveCharges: '120.20',
        effectiveNet: '1879.90',
      },
      positiveNet: '1879.90', negativeNet: null,
      currentRows: 2, supersededRows: 0,
    }, json(await cs.effectiveRaw(A, 'inv-a2')));
    expect(await cs.effectiveRaw(A, 'inv-b1')).toBeNull();
    expect(await cs.effectiveRaw(C, 'inv-a1')).toBeNull();
  });

  it('listFinanceRules zero-diff: format NULLS LAST, versions child, Decimal exact', async () => {
    const rule = (over: Record<string, unknown>) => ({
      tenantId: A, id: 'fr-a3', courier: 'carrybee', format: 'xlsx',
      netRule: 'collected-charges', chargeComponents: [{ field: 'charge' }],
      residualThreshold: '0.00', tolerance: '0.50',
      identifierOrder: ['consignment'], isPrecedence: 0, version: 1,
      note: null, approved: true, approvedById: 'user-a1',
      approvedAt: D('2026-12-01'), createdAt: D('2026-12-01'),
      updatedAt: D('2026-12-01'), versions: [], ...over,
    });
    assertZeroDiff('financeRules', [
      rule({}),
      rule({
        id: 'fr-a1', courier: 'pathao', format: 'csv',
        residualThreshold: '100.00', tolerance: '1.00', version: 2,
        versions: [
          { version: 1, snapshot: { v: 1 }, approvedById: 'user-a1', approvedAt: D('2026-12-01'), createdAt: D('2026-12-01') },
          { version: 2, snapshot: { v: 2 }, approvedById: null, approvedAt: null, createdAt: D('2026-12-02') },
        ],
      }),
      rule({
        id: 'fr-a2', courier: 'pathao', format: null,
        residualThreshold: '100.00', tolerance: '1.00',
        note: 'draft rule', approved: false, approvedById: null,
        approvedAt: null,
      }),
    ], json(await cs.listFinanceRules(A)));
    expect(await cs.listFinanceRules(C)).toEqual([]);
  });

  it('listInvoicesRaw zero-diff: createdAt DESC tie id ASC, _count exceptions, JSON-null totals, filters/search/dates', async () => {
    const item = (over: Record<string, unknown>) => ({
      id: 'inv-a2', displayId: 'CS-A2', courier: 'steadfast',
      provider: 'steadfast', credentialSetId: 'cred-1',
      invoiceNo: 'inv-200', invoiceDate: D('2026-12-03'), rowCount: 2,
      state: 'READY_FOR_REVIEW', accountingStatus: 'PENDING',
      effectiveTotals: null, isRevision: false, finalizedAt: null,
      createdAt: D('2026-12-03'), _count: { exceptions: 2 }, ...over,
    });
    const all = await cs.listInvoicesRaw(A, {}, 1, 25);
    expect(all.total).toBe(4);
    assertZeroDiff('invoices', [
      item({}),
      item({
        id: 'inv-a3', displayId: 'CS-A3', courier: 'pathao', provider: null,
        invoiceNo: null, invoiceDate: D('2026-12-04'), rowCount: 0,
        state: 'ANALYZED', _count: { exceptions: 0 },
      }),
      item({
        id: 'inv-a1', displayId: 'CS-A1', courier: 'pathao', provider: null,
        credentialSetId: null, invoiceNo: 'INV-100',
        invoiceDate: D('2026-12-01'), rowCount: 4,
        state: 'ACCOUNTING_POSTED', accountingStatus: 'POSTED',
        effectiveTotals: { collected: 1000, charges: 110, net: 890 },
        finalizedAt: D('2026-12-05'), createdAt: D('2026-12-02'),
      }),
      item({
        id: 'inv-a4', displayId: 'CS-A4', courier: 'redx', provider: null,
        credentialSetId: null, invoiceNo: 'INV-400',
        invoiceDate: D('2026-11-15'), rowCount: 1, state: 'ADJUSTED',
        accountingStatus: 'POSTED', finalizedAt: D('2026-11-20'),
        createdAt: D('2026-11-16'), _count: { exceptions: 0 },
      }),
    ], json(all.items));
    const ids = async (q: Parameters<typeof cs.listInvoicesRaw>[1]) =>
      (await cs.listInvoicesRaw(A, q, 1, 25)).items.map((i) => i.id);
    expect(await ids({ draft: true })).toEqual(['inv-a3']);
    expect(await ids({ state: 'ACCOUNTING_POSTED' })).toEqual(['inv-a1']);
    expect(await ids({ courier: 'pathao' })).toEqual(['inv-a3', 'inv-a1']);
    expect(await ids({ credentialSetId: 'legacy' })).toEqual(['inv-a1', 'inv-a4']);
    expect(await ids({ credentialSetId: 'cred-1' })).toEqual(['inv-a2', 'inv-a3']);
    // Case-insensitive contains on displayId/invoiceNo.
    expect(await ids({ search: 'inv-1' })).toEqual(['inv-a1']);
    expect(await ids({ search: 'cs-a' })).toEqual(['inv-a2', 'inv-a3', 'inv-a1', 'inv-a4']);
    // Literal % _ must not act as ILIKE wildcards.
    expect(await ids({ search: '%_' })).toEqual([]);
    expect(await ids({ search: 'INV\\-100' })).toEqual([]);
    expect(await ids({ from: '2026-12-03T00:00:00.000Z', to: '2026-12-04T23:59:59.000Z' }))
      .toEqual(['inv-a2', 'inv-a3']);
    const page2 = await cs.listInvoicesRaw(A, {}, 2, 2);
    expect(page2.total).toBe(4);
    expect(page2.items.map((i) => i.id)).toEqual(['inv-a1', 'inv-a4']);
    expect(await cs.listInvoicesRaw(C, {}, 1, 25))
      .toEqual({ total: 0, items: [] });
  });

  it('overviewRaw zero-diff: byState/exceptions/flow/shipping/accountGroups/invariant, account variants', async () => {
    const from = new Date('2026-12-01T00:00:00.000Z');
    const to = new Date('2026-12-31T23:59:59.000Z');
    const raw = await cs.overviewRaw(A, from, to, undefined);
    assertZeroDiff('overview', {
      byState: sortBy([
        { state: 'ACCOUNTING_POSTED', _count: { _all: 1 } },
        { state: 'ADJUSTED', _count: { _all: 1 } },
        { state: 'ANALYZED', _count: { _all: 1 } },
        { state: 'READY_FOR_REVIEW', _count: { _all: 1 } },
      ], (r) => r.state),
      exceptionCounts: sortBy([
        { severity: 'red', status: 'acknowledged', _count: { _all: 1 } },
        { severity: 'red', status: 'open', _count: { _all: 2 } },
        { severity: 'yellow', status: 'open', _count: { _all: 1 } },
        { severity: 'yellow', status: 'resolved', _count: { _all: 1 } },
      ], (r) => `${r.severity}:${r.status}`),
      flowSums: {
        effectiveCollected: '1000.00', effectiveCharges: '110.00',
        effectiveNet: '890.00',
      },
      flowPositiveNet: '940.00', flowNegativeNet: '-50.00',
      // ord-a1 60.00 + ord-a2 50.00 + ord-a4 45.50: the Prisma
      // shipping aggregate has NO finalizedAt range (all finalized).
      shippingCharge: '155.50',
      accountGroups: [{
        credentialSetId: null, _count: { _all: 2 },
        _sum: {
          effectiveCollected: '1000.00', effectiveCharges: '110.00',
          effectiveNet: '890.00',
        },
      }],
      // All finalized periods: inv-a1 110 + inv-a4 45.50.
      invariantCharges: '155.50',
    }, json({
      ...raw,
      byState: sortBy(raw.byState, (r) => String(r.state)),
      exceptionCounts: sortBy(raw.exceptionCounts, (r) => `${r.severity}:${r.status}`),
    }));

    const cred = await cs.overviewRaw(A, from, to, 'cred-1');
    assertZeroDiff('overview cred-1', {
      byState: sortBy([
        { state: 'ANALYZED', _count: { _all: 1 } },
        { state: 'READY_FOR_REVIEW', _count: { _all: 1 } },
      ], (r) => r.state),
      exceptionCounts: sortBy([
        { severity: 'red', status: 'acknowledged', _count: { _all: 1 } },
        { severity: 'yellow', status: 'resolved', _count: { _all: 1 } },
      ], (r) => `${r.severity}:${r.status}`),
      flowSums: {
        effectiveCollected: null, effectiveCharges: null, effectiveNet: null,
      },
      flowPositiveNet: null, flowNegativeNet: null,
      shippingCharge: null,
      // accountGroups is deliberately unfiltered (Prisma twin).
      accountGroups: [{
        credentialSetId: null, _count: { _all: 2 },
        _sum: {
          effectiveCollected: '1000.00', effectiveCharges: '110.00',
          effectiveNet: '890.00',
        },
      }],
      invariantCharges: null,
    }, json({
      ...cred,
      byState: sortBy(cred.byState, (r) => String(r.state)),
      exceptionCounts: sortBy(cred.exceptionCounts, (r) => `${r.severity}:${r.status}`),
    }));

    const legacy = await cs.overviewRaw(A, from, to, null);
    expect(sortBy(legacy.byState, (r) => String(r.state))
      .map((r) => r.state)).toEqual(['ACCOUNTING_POSTED', 'ADJUSTED']);
    // Exceptions on credentialSetId-null invoices only (inv-a1's two;
    // ex-a5's invoice is cross-tenant and joins to nothing).
    expect(sortBy(legacy.exceptionCounts, (r) => `${r.severity}:${r.status}`))
      .toEqual([
        { severity: 'red', status: 'open', _count: { _all: 1 } },
        { severity: 'yellow', status: 'open', _count: { _all: 1 } },
      ]);
    expect(json(legacy.invariantCharges)).toBe('155.50');
    const empty = await cs.overviewRaw(C, from, to, undefined);
    expect(empty.byState).toEqual([]);
    expect(json(empty.flowSums)).toEqual({
      effectiveCollected: null, effectiveCharges: null, effectiveNet: null,
    });
  });

  it('balancesOrders zero-diff: COD/not-trashed/not-Cancelled, payments+settlement children, courier/account dispatch filters', async () => {
    const orders = await cs.balancesOrders(A, {});
    assertZeroDiff('balances', [
      {
        id: 'ord-a1', displayId: 'ORD-A1', total: '1010.00',
        courierStatus: 'delivered',
        payments: [
          { amount: '100.00', status: 'PAID', appliedCreditAmount: null, gatewayCode: 'bkash' },
          { amount: '940.00', status: 'PAID', appliedCreditAmount: '0.00', gatewayCode: 'courier_settlement' },
        ],
        status: { name: 'Delivered' },
        courierSettlementRows: [{
          effectiveCollected: '1000.00', effectiveCharges: '60.00',
          effectiveNet: '940.00', invoiceId: 'inv-a1',
          credentialSetId: null,
        }],
      },
      {
        id: 'ord-a2', displayId: 'ORD-A2', total: '550.00',
        courierStatus: null,
        payments: [
          { amount: '50.00', status: 'PENDING', appliedCreditAmount: null, gatewayCode: 'cash' },
        ],
        status: { name: 'Confirmed' },
        courierSettlementRows: [{
          effectiveCollected: '0.00', effectiveCharges: '50.00',
          effectiveNet: '-50.00', invoiceId: 'inv-a1',
          credentialSetId: null,
        }],
      },
      {
        id: 'ord-a4', displayId: 'ORD-A4', total: '300.00',
        courierStatus: 'returned', payments: [],
        status: { name: 'Delivered' },
        courierSettlementRows: [{
          effectiveCollected: '300.00', effectiveCharges: '45.50',
          effectiveNet: '254.50', invoiceId: 'inv-a4',
          credentialSetId: null,
        }],
      },
      {
        id: 'ord-a6', displayId: 'ORD-A6', total: '400.00',
        courierStatus: null, payments: [], status: null,
        courierSettlementRows: [],
      },
    ], json(orders));
    expect((await cs.balancesOrders(A, { courier: 'pathao' })).map((o) => o.id))
      .toEqual(['ord-a1', 'ord-a6']);
    // B's redx dispatch for ord-a4 must not pull it in.
    expect(await cs.balancesOrders(A, { courier: 'redx' })).toEqual([]);
    const legacy = await cs.balancesOrders(A, { credentialSetId: 'legacy' });
    expect(legacy.map((o) => o.id)).toEqual(['ord-a1']);
    const cred = await cs.balancesOrders(A, { credentialSetId: 'cred-1' });
    expect(cred.map((o) => o.id)).toEqual(['ord-a2', 'ord-a6']);
    // Settlement-row child honours the account filter too.
    expect(cred[0].courierSettlementRows).toEqual([]);
    expect(await cs.balancesOrders(C, {})).toEqual([]);
  });
});

describe('packet16a commissions golden', () => {
  it('listCommissionablePurposes zero-diff: sortOrder + id tie, B status invisible', async () => {
    assertZeroDiff('purposes', [
      { id: 'st-delivered', name: 'Delivered', color: '#222222' },
      { id: 'st-confirmed', name: 'Confirmed', color: '#111111' },
      { id: 'st-returned', name: 'Returned', color: '#333333' },
      { id: 'st-cancelled', name: 'Cancelled', color: '#111111' },
    ], await comm.listCommissionablePurposes(A, [
      'Confirmed', 'Packed', 'Shipping', 'Delivered', 'Returned', 'Cancelled',
    ]));
    expect(await comm.listCommissionablePurposes(C, ['Confirmed'])).toEqual([]);
  });

  it('listRulesV2 zero-diff: full shape, employee/department join, cross-tenant employee null, displays', async () => {
    const { rules, displays } = await comm.listRulesV2(A, {});
    const rule = (over: Record<string, unknown>) => ({
      tenantId: A, id: 'rule-a1', employeeId: 'emp-a1',
      name: 'Confirmed bonus', purpose: 'Confirmed', amountType: 'fixed',
      amount: '50.00', valueBasis: 'order_total',
      minOrderAmount: '500.00', capPerOrder: null, minimumCount: null,
      thresholdPeriod: null, effectiveFrom: D('2026-12-01'),
      effectiveTo: null, isActive: true, createdById: 'user-a1',
      createdAt: D('2026-12-01'), updatedAt: D('2026-12-02'),
      employee: {
        id: 'emp-a1', employeeId: 'EMP-001', betterAuthUserId: 'central-a1',
        profilePictureUrl: 'https://x/a1.png',
        department: { name: 'Sales' },
      },
      ...over,
    });
    assertZeroDiff('rulesV2', [
      rule({}),
      rule({
        id: 'rule-a2', name: null, purpose: 'Delivered',
        amountType: 'percent', amount: '2.50', minOrderAmount: null,
        capPerOrder: '100.00', minimumCount: 3,
        thresholdPeriod: 'monthly', effectiveFrom: null,
        effectiveTo: D('2026-12-31'), isActive: false,
        createdAt: D('2026-12-02'),
      }),
      rule({
        id: 'rule-a3', employeeId: 'emp-a2', name: null, amount: '30.00',
        minOrderAmount: null, effectiveFrom: null,
        updatedAt: D('2026-12-01'),
        employee: {
          id: 'emp-a2', employeeId: 'EMP-002',
          betterAuthUserId: 'central-a2', profilePictureUrl: null,
          department: null,
        },
      }),
      rule({
        id: 'rule-a4', employeeId: 'emp-b1', name: null,
        purpose: 'Returned', amount: '10.00', minOrderAmount: null,
        effectiveFrom: null, createdAt: D('2026-12-03'),
        updatedAt: D('2026-12-03'), employee: null,
      }),
    ], json(rules));
    assertZeroDiff('rule displays', {
      'central-a1': {
        centralUserId: 'central-a1', name: 'আরিফ হোসেন',
        email: 'arif@a.test',
      },
      'central-a2': {
        centralUserId: 'central-a2', name: 'Sara', email: 'sara@a.test',
      },
    }, displaysObj(displays));
    expect((await comm.listRulesV2(A, { employeeId: 'emp-a1', isActive: true }))
      .rules.map((r) => r.id)).toEqual(['rule-a1']);
    expect((await comm.listRulesV2(A, { isActive: false }))
      .rules.map((r) => r.id)).toEqual(['rule-a2']);
    const empty = await comm.listRulesV2(C, {});
    expect(empty.rules).toEqual([]);
    expect(empty.displays.size).toBe(0);
  });

  it('summaryRaw zero-diff: groupBy sums/counts, paid split, department precedence, range, empty', async () => {
    const raw = await comm.summaryRaw(A, {});
    assertZeroDiff('summary', {
      byEmployee: [
        { employeeId: 'emp-a1', _sum: { amount: '63.75' }, _count: { _all: 3 } },
        { employeeId: 'emp-a2', _sum: { amount: '30.00' }, _count: { _all: 1 } },
        { employeeId: 'emp-a3', _sum: { amount: '30.00' }, _count: { _all: 1 } },
      ],
      byPurpose: [
        { employeeId: 'emp-a1', purpose: 'Confirmed', _sum: { amount: '50.00' }, _count: { _all: 2 } },
        { employeeId: 'emp-a1', purpose: 'Delivered', _sum: { amount: '13.75' }, _count: { _all: 1 } },
        { employeeId: 'emp-a2', purpose: 'Confirmed', _sum: { amount: '30.00' }, _count: { _all: 1 } },
        { employeeId: 'emp-a3', purpose: 'Confirmed', _sum: { amount: '30.00' }, _count: { _all: 1 } },
      ],
      employees: [
        { id: 'emp-a1', employeeId: 'EMP-001', betterAuthUserId: 'central-a1', profilePictureUrl: 'https://x/a1.png', department: { name: 'Sales' } },
        { id: 'emp-a2', employeeId: 'EMP-002', betterAuthUserId: 'central-a2', profilePictureUrl: null, department: null },
        { id: 'emp-a3', employeeId: 'EMP-003', betterAuthUserId: 'central-a3', profilePictureUrl: null, department: { name: 'Sales' } },
      ],
      paidAgg: [{ employeeId: 'emp-a1', _sum: { amount: '13.75' } }],
    }, json({
      byEmployee: sortBy(raw.byEmployee, (r) => String(r.employeeId)),
      byPurpose: sortBy(raw.byPurpose, (r) => `${r.employeeId}:${r.purpose}`),
      employees: sortBy(raw.employees, (r) => String(r.id)),
      paidAgg: raw.paidAgg,
    }));
    // central-a3 has no User row: absent, not a B-SECRET leak.
    expect([...raw.displays.keys()].sort()).toEqual(['central-a1', 'central-a2']);

    // Department replaces employeeId (Prisma buildWhere precedence).
    const dept = await comm.summaryRaw(A, {
      departmentId: 'dept-a', employeeId: 'emp-a2',
    });
    expect(sortBy(dept.byEmployee, (r) => String(r.employeeId))
      .map((r) => r.employeeId)).toEqual(['emp-a1', 'emp-a3']);
    const ranged = await comm.summaryRaw(A, {
      from: new Date('2026-12-03T00:00:00.000Z'),
      to: new Date('2026-12-03T23:59:59.999Z'),
    });
    expect(sortBy(ranged.byEmployee, (r) => String(r.employeeId))
      .map((r) => [r.employeeId, json(r._sum.amount), r._count._all]))
      .toEqual([['emp-a1', '13.75', 2], ['emp-a2', '30.00', 1]]);
    const empty = await comm.summaryRaw(A, { employeeId: 'nobody' });
    expect(empty.byEmployee).toEqual([]);
    expect(empty.employees).toEqual([]);
    expect(empty.displays.size).toBe(0);
    expect((await comm.summaryRaw(C, {})).byEmployee).toEqual([]);
  });

  it('byRuleRaw zero-diff: grouped sums, rule+employee join, displays', async () => {
    const raw = await comm.byRuleRaw(A, {});
    assertZeroDiff('byRule', {
      grouped: [
        { ruleId: 'rule-a1', purpose: 'Confirmed', _sum: { amount: '50.00' }, _count: { _all: 2 } },
        { ruleId: 'rule-a2', purpose: 'Delivered', _sum: { amount: '13.75' }, _count: { _all: 1 } },
        { ruleId: 'rule-a3', purpose: 'Confirmed', _sum: { amount: '60.00' }, _count: { _all: 2 } },
      ],
      rules: [
        { id: 'rule-a1', name: 'Confirmed bonus', employeeId: 'emp-a1', amountType: 'fixed', amount: '50.00', employee: { betterAuthUserId: 'central-a1' } },
        { id: 'rule-a2', name: null, employeeId: 'emp-a1', amountType: 'percent', amount: '2.50', employee: { betterAuthUserId: 'central-a1' } },
        { id: 'rule-a3', name: null, employeeId: 'emp-a2', amountType: 'fixed', amount: '30.00', employee: { betterAuthUserId: 'central-a2' } },
      ],
    }, json({
      grouped: sortBy(raw.grouped, (r) => String(r.ruleId)),
      rules: sortBy(raw.rules, (r) => String(r.id)),
    }));
    expect([...raw.displays.keys()].sort()).toEqual(['central-a1', 'central-a2']);
    expect((await comm.byRuleRaw(C, {})).grouped).toEqual([]);
  });

  it('earningDetailRaw zero-diff: snapshot fields, joins, reversals, cross-tenant status null, isolation', async () => {
    const detail = await comm.earningDetailRaw(A, 'led-a1');
    assertZeroDiff('earningDetail', {
      row: {
        id: 'led-a1', ruleId: 'rule-a1', purpose: 'Confirmed',
        qualifiedAt: D('2026-12-02'), amountType: 'fixed',
        ruleAmount: '50.00', valueBasis: 'order_total',
        sourceAmount: '1010.00', amount: '50.00', capApplied: false,
        minimumCount: null, thresholdPeriod: null,
        countAtQualification: null, periodKey: '2026-12',
        status: 'approved', payslipId: null, createdAt: D('2026-12-02'),
        employee: {
          id: 'emp-a1', employeeId: 'EMP-001',
          betterAuthUserId: 'central-a1', department: { name: 'Sales' },
        },
        order: {
          id: 'ord-a1', displayId: 'ORD-A1', total: '1010.00',
          subtotal: '950.00', status: { name: 'Delivered' },
        },
        transition: {
          fromStatus: 'Pending', toStatus: 'Confirmed',
          actorUserId: 'user-a1', occurredAt: D('2026-12-02'),
          isFirstForStatus: true,
        },
        reversals: [
          { id: 'rev2-a1', amount: '20.00', reason: 'partial refund', refundedAmount: '400.00', reversedAt: D('2026-12-04') },
          { id: 'rev2-a2', amount: '5.00', reason: 'adjustment', refundedAmount: null, reversedAt: D('2026-12-05') },
        ],
      },
      rule: {
        id: 'rule-a1', name: 'Confirmed bonus', amount: '50.00',
        amountType: 'fixed', isActive: true,
      },
    }, json({ row: detail?.row, rule: detail?.rule }));
    expect(detail?.displays.get('central-a1')?.name).toBe('আরিফ হোসেন');

    // led-a4's order status is tenant B's: status reads null.
    const orphan = await comm.earningDetailRaw(A, 'led-a4');
    expect(orphan?.row.order.status).toBeNull();
    expect(orphan?.row.employee.id).toBe('emp-a3');
    expect(orphan?.displays.size).toBe(0);
    expect(await comm.earningDetailRaw(A, 'led-b1')).toBeNull();
    expect(await comm.earningDetailRaw(C, 'led-a1')).toBeNull();
  });

  it('drilldownRaw + trendRows zero-diff: qualifiedAt DESC tie id ASC, totals, range', async () => {
    const page1 = await comm.drilldownRaw(A, { employeeId: 'emp-a1' }, 1, 2);
    expect(page1.total).toBe(3);
    expect(json(page1.sumAmount)).toBe('63.75');
    const row = (over: Record<string, unknown>) => ({
      id: 'led-a2', orderId: 'ord-a2', purpose: 'Delivered',
      amount: '13.75', qualifiedAt: D('2026-12-03'), status: 'paid',
      order: {
        displayId: 'ORD-A2', total: '550.00',
        status: { name: 'Confirmed' },
      },
      ...over,
    });
    assertZeroDiff('drilldown page1', [
      row({}),
      row({
        id: 'led-a5', orderId: 'ord-a6', purpose: 'Confirmed',
        amount: '0.00', status: 'approved',
        order: { displayId: 'ORD-A6', total: '400.00', status: null },
      }),
    ], json(page1.rows));
    const page2 = await comm.drilldownRaw(A, { employeeId: 'emp-a1' }, 2, 2);
    expect(page2.rows.map((r) => r.id)).toEqual(['led-a1']);
    const purpose = await comm.drilldownRaw(
      A, { employeeId: 'emp-a1', purpose: 'Confirmed' }, 1, 20,
    );
    expect(purpose.rows.map((r) => r.id)).toEqual(['led-a5', 'led-a1']);
    expect(json(purpose.sumAmount)).toBe('50.00');
    expect(await comm.drilldownRaw(C, { employeeId: 'emp-a1' }, 1, 20))
      .toEqual({ rows: [], total: 0, sumAmount: null });

    const trend = await comm.trendRows(
      A, 'emp-a1',
      new Date('2026-12-01T00:00:00.000Z'),
      new Date('2026-12-31T00:00:00.000Z'),
    );
    assertZeroDiff('trend', [
      { amount: '50.00', qualifiedAt: D('2026-12-02'), periodKey: '2026-12' },
      { amount: '13.75', qualifiedAt: D('2026-12-03'), periodKey: '2026-12' },
      { amount: '0.00', qualifiedAt: D('2026-12-03'), periodKey: '2026-12' },
    ], json(trend));
    const allTrend = await comm.trendRows(
      A, undefined,
      new Date('2026-12-01T00:00:00.000Z'),
      new Date('2026-12-31T00:00:00.000Z'),
    );
    expect(allTrend).toHaveLength(4); // led-a4 is November, led-b1 is B.
    expect(await comm.trendRows(
      C, undefined,
      new Date('2026-12-01T00:00:00.000Z'),
      new Date('2026-12-31T00:00:00.000Z'),
    )).toEqual([]);
  });

  it('listLegacyRules zero-diff: createdAt DESC tie, triggerStatus full shape / cross-tenant null', async () => {
    const rule = (over: Record<string, unknown>) => ({
      tenantId: A, id: 'lrule-a2', employeeId: 'emp-a2',
      triggerStatusId: null, amountType: 'percent', amount: '1.50',
      valueBasis: 'order_total', minOrderAmount: null,
      capPerOrder: '25.00', isActive: false, createdById: 'user-a1',
      createdAt: D('2026-12-03'), updatedAt: D('2026-12-03'),
      employee: { id: 'emp-a2', employeeId: 'EMP-002' },
      triggerStatus: null, ...over,
    });
    assertZeroDiff('legacyRules', [
      rule({}),
      rule({
        id: 'lrule-a3', employeeId: 'emp-a1',
        triggerStatusId: 'st-b-confirmed', amountType: 'fixed',
        amount: '15.00', minOrderAmount: '100.00', capPerOrder: null,
        isActive: true,
        employee: { id: 'emp-a1', employeeId: 'EMP-001' },
      }),
      rule({
        id: 'lrule-a1', employeeId: 'emp-a1',
        triggerStatusId: 'st-confirmed', amountType: 'fixed',
        amount: '40.00', minOrderAmount: '100.00', capPerOrder: null,
        isActive: true, createdAt: D('2026-12-02'),
        updatedAt: D('2026-12-02'),
        employee: { id: 'emp-a1', employeeId: 'EMP-001' },
        triggerStatus: {
          tenantId: A, id: 'st-confirmed', name: 'Confirmed',
          color: '#111111', nextStatuses: [], isInitial: false,
          isFinal: false, sortOrder: 2, createdAt: D('2026-12-01'),
        },
      }),
    ], json(await comm.listLegacyRules(A, {})));
    expect((await comm.listLegacyRules(A, { employeeId: 'emp-a1', isActive: true }))
      .map((r) => r.id)).toEqual(['lrule-a3', 'lrule-a1']);
    expect(await comm.listLegacyRules(C, {})).toEqual([]);
  });

  it('listEarningsRaw zero-diff: joins, rule/reversals children, totals + reversal aggregate, filters', async () => {
    const raw = await comm.listEarningsRaw(A, {}, 1, 20);
    expect(raw.total).toBe(4);
    expect(json(raw.totalAmount)).toBe('94.50');
    expect(json(raw.reversalAmount)).toBe('55.00');
    const legacyRuleShape = (over: Record<string, unknown>) => ({
      tenantId: A, id: 'lrule-a1', employeeId: 'emp-a1',
      triggerStatusId: 'st-confirmed', amountType: 'fixed',
      amount: '40.00', valueBasis: 'order_total',
      minOrderAmount: '100.00', capPerOrder: null, isActive: true,
      createdById: 'user-a1', createdAt: D('2026-12-02'),
      updatedAt: D('2026-12-02'), ...over,
    });
    const earning = (over: Record<string, unknown>) => ({
      tenantId: A, id: 'earn-a2', employeeId: 'emp-a1', ruleId: 'lrule-a1',
      orderId: 'ord-a2', amount: '40.00', status: 'paid',
      payslipId: 'slip-1', createdAt: D('2026-12-03'),
      employee: { id: 'emp-a1', employeeId: 'EMP-001' },
      rule: legacyRuleShape({}),
      order: { id: 'ord-a2', displayId: 'ORD-A2', total: '550.00' },
      reversals: [{
        id: 'lrev-a2', amount: '40.00', reason: 'full refund',
        reversedAt: D('2026-12-05'), reversedById: null,
      }],
      ...over,
    });
    assertZeroDiff('earnings', [
      earning({}),
      earning({
        id: 'earn-a3', employeeId: 'emp-a2', ruleId: 'lrule-a2',
        orderId: 'ord-a4', amount: '4.50', status: 'approved',
        payslipId: null,
        employee: { id: 'emp-a2', employeeId: 'EMP-002' },
        rule: legacyRuleShape({
          id: 'lrule-a2', employeeId: 'emp-a2', triggerStatusId: null,
          amountType: 'percent', amount: '1.50', minOrderAmount: null,
          capPerOrder: '25.00', isActive: false,
          createdAt: D('2026-12-03'), updatedAt: D('2026-12-03'),
        }),
        order: { id: 'ord-a4', displayId: 'ORD-A4', total: '300.00' },
        reversals: [],
      }),
      earning({
        id: 'earn-a1', orderId: 'ord-a1', status: 'approved',
        payslipId: null, createdAt: D('2026-12-02'),
        order: { id: 'ord-a1', displayId: 'ORD-A1', total: '1010.00' },
        reversals: [{
          id: 'lrev-a1', amount: '15.00', reason: 'refund',
          reversedAt: D('2026-12-04'), reversedById: 'user-a1',
        }],
      }),
      earning({
        id: 'earn-a4', ruleId: 'lrule-b1', orderId: 'ord-b1',
        amount: '10.00', status: 'approved', payslipId: null,
        createdAt: D('2026-12-01'), rule: null, order: null,
        reversals: [],
      }),
    ], json(raw.data));
    expect(JSON.stringify(raw)).not.toContain('B-SECRET');

    const reversed = await comm.listEarningsRaw(A, { reversed: 'true' }, 1, 20);
    expect(reversed.data.map((r) => r.id)).toEqual(['earn-a2', 'earn-a1']);
    expect(json(reversed.totalAmount)).toBe('80.00');
    expect(json(reversed.reversalAmount)).toBe('55.00');
    const notReversed = await comm.listEarningsRaw(A, { reversed: 'false' }, 1, 20);
    expect(notReversed.data.map((r) => r.id)).toEqual(['earn-a3', 'earn-a4']);
    expect(notReversed.reversalAmount).toBeNull();
    expect((await comm.listEarningsRaw(A, { inPayroll: 'true' }, 1, 20))
      .data.map((r) => r.id)).toEqual(['earn-a2']);
    expect((await comm.listEarningsRaw(A, { inPayroll: 'false' }, 1, 20))
      .data.map((r) => r.id)).toEqual(['earn-a3', 'earn-a1', 'earn-a4']);
    const page2 = await comm.listEarningsRaw(A, {}, 2, 2);
    expect(page2.data.map((r) => r.id)).toEqual(['earn-a1', 'earn-a4']);
    const empty = await comm.listEarningsRaw(C, {}, 1, 20);
    expect(empty).toEqual({
      data: [], total: 0, totalAmount: null, reversalAmount: null,
    });
  });
});

describe('packet16a RLS isolation', () => {
  it('no tenant GUC = 0 rows on raw pool, every table', async () => {
    const client = await rawPool.connect();
    try {
      for (const table of Object.keys(TABLES)) {
        const res = await client.query(
          `SELECT count(*)::int AS n FROM "${table}"`,
        );
        expect(res.rows[0].n).toBe(0);
      }
    } finally {
      client.release();
    }
  });
});
