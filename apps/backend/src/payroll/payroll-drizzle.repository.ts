import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  addMoney,
  divMoney,
  money,
  moneyToString,
  mulMoney,
  roundMoney,
  subMoney,
  type MoneyInput,
  type MoneyValue,
} from '../common/finance/money';
import { dhakaDateString, toDhakaDateOnly } from '../common/utils/dhaka-time';

/**
 * Drizzle read path for payroll + HR payroll ledgers/payments
 * (packet11-E, dual-path flag-off, stock pattern). READ-ONLY
 * cluster ONLY — 25 Prisma sites:
 * PayrollService findAllPayslips data+count (2) + summary
 * groupBy/aggregates (6), findPayslip detail (1), getPayments
 * (1), getSalaryStructure (1), getSalaryStructureHistory
 * employee+structures (2), getSummary bundle (6: employee,
 * current structure, structures, recent payslips, settled
 * payslips+payment amounts, paid aggregate);
 * HrPaymentsService.findPayments payslip+payments (2);
 * HrLedgersService findEarnings/findDeductions data+count (4).
 *
 * Money writes (packet22-C, granular keys, all flag OFF until
 * the coordinator registers them — never extend 'payroll.writes'):
 * 'payroll.generate-pay' payslip generation + duplicate guard +
 * ledger/commission snapshot claim; 'payroll.salary-structure'
 * setSalaryStructure; 'payroll.payment' payment create/void
 * (journal post/reverse stays the existing post-commit
 * PaymentJournalService leg on BOTH paths, exactly as today);
 * 'payroll.ledger' ledger create/approve; 'payroll.finalize'
 * approvePayslip + setStatus approved/cancelled incl. the
 * compensation-expense post/reverse leg replicated in SQL
 * (unique (tenant,sourceType,sourceId) ON CONFLICT DO NOTHING).
 * Exact bignumber arithmetic (DEC-13): DB decimals travel ::text,
 * DTO JS numbers enter via their shortest round-trip string
 * (String(n)) and round ONCE (HALF_UP 2dp) at the persist
 * boundary; totals are exact sums of rounded components; the
 * pro-rata ratio is divMoney(elapsedMs, spanMs). Each closure is
 * ONE withTenant tx: guard reads, locks (employee/payslip row
 * FOR UPDATE, tenant-scoped), writes and claim updates commit
 * or roll back together — the legacy paths read guards outside
 * their txs, so concurrent double-pay/double-claim/double-active
 * -structure races are refused here (pinned divergences, golden
 * spec). Payslip exactly-once rests on the [employeeId,
 * periodKey] unique: 23505 -> the service's ConflictException.
 * PINNED/refused: summary/getSummary read shaping stays the
 * shared legacy Number() edge (payroll.reads); no other payroll
 * money write exists outside these closures.
 *
 * Writes (packet20f, 'payroll.writes', flag OFF): ONLY the
 * setStatus 'reviewed' leg — status/reviewedAt/reviewedById,
 * no money column, no expense leg. One read-write withTenant
 * tx folding guard read + conditional UPDATE (status='draft')
 * + items/employee return shape. Guard errors are the
 * service's exact Nest exceptions/messages.
 * findPayslip/getSummary return the full Employee row exactly as
 * Prisma does today (incl. bank/NID fields already exposed by
 * the existing API shape — no new column is exposed, no
 * credential/secret column exists on these tables).
 *
 * SQL-first parameterized pure SQL, withTenant RLS + explicit
 * tenant_id = $1 on every query/join/subquery. Every Decimal
 * (payslip totals, item/payment/ledger amounts, salary fields,
 * aggregate sums) pinned ::text -> Prisma.Decimal exact string
 * for row shapes; summary sums travel as exact strings/null and
 * the service's existing Number/rounding shaping is shared.
 * TIMESTAMP(3) AT TIME ZONE 'UTC', enums ::text, parent-first
 * bounded children (= ANY(ids)). Id tiebreakers inside
 * previously unspecified order. Errors surface; flag-off is
 * the rollback.
 */

type Kind = 'date' | 'date?' | 'dec' | 'dec?';
type Col = [field: string, expr?: string, kind?: Kind];
type Row = Record<string, unknown>;

function cols(alias: string, spec: Col[], prefix = ''): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date' || k === 'date?'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec' || k === 'dec?'
            ? `${base}::text`
            : base;
      return `${sql} AS "${prefix}${f}"`;
    })
    .join(', ');
}

/** RETURNING list for a spec: unqualified columns, same casts/aliases. */
function returningCols(spec: Col[]): string {
  return cols('@@', spec).replaceAll('@@.', '').replaceAll('@@', '');
}

function mapRow(row: Row, spec: Col[], prefix = ''): any {
  const out: Row = {};
  for (const [f, , k] of spec) {
    const v = row[`${prefix}${f}`];
    out[f] =
      v === null || v === undefined
        ? null
        : k === 'date' || k === 'date?'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : k === 'dec' || k === 'dec?'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

const EMPLOYEE: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['betterAuthUserId'],
  ['employeeId'],
  ['departmentId'],
  ['designationId'],
  ['accessPresetId'],
  ['reportingToId'],
  ['employmentType', '@."employmentType"::text'],
  ['status', '@.status::text'],
  ['joiningDate', undefined, 'date'],
  ['exitDate', undefined, 'date?'],
  ['salary', undefined, 'dec?'],
  ['bankAccountNo'],
  ['bankName'],
  ['profilePictureUrl'],
  ['notes'],
  ['dateOfBirth', undefined, 'date?'],
  ['gender', '@.gender::text'],
  ['nationality'],
  ['nidNumber'],
  ['presentAddress'],
  ['permanentAddress'],
  ['emergencyContactName'],
  ['emergencyContactPhone'],
  ['emergencyContactRelation'],
  ['confirmationDate', undefined, 'date?'],
  ['exitReason'],
  ['attendanceMethod', '@."attendanceMethod"::text'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const STRUCTURE: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['employeeId'],
  ['basicSalary', undefined, 'dec'],
  ['houseAllowance', undefined, 'dec'],
  ['medicalAllowance', undefined, 'dec'],
  ['transportAllowance', undefined, 'dec'],
  ['otherAllowance', undefined, 'dec'],
  ['taxDeduction', undefined, 'dec'],
  ['insuranceDeduction', undefined, 'dec'],
  ['otherDeduction', undefined, 'dec'],
  ['totalEarnings', undefined, 'dec'],
  ['totalDeductions', undefined, 'dec'],
  ['netSalary', undefined, 'dec'],
  ['effectiveFrom', undefined, 'date'],
  ['effectiveTo', undefined, 'date?'],
  ['isActive'],
  ['createdById'],
  ['updatedById'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const PAYSLIP: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['employeeId'],
  ['periodStart', undefined, 'date'],
  ['periodEnd', undefined, 'date'],
  ['totalEarnings', undefined, 'dec'],
  ['totalDeductions', undefined, 'dec'],
  ['netPay', undefined, 'dec'],
  ['status', '@.status::text'],
  ['generatedAt', undefined, 'date'],
  ['paidAt', undefined, 'date?'],
  ['reviewedAt', undefined, 'date?'],
  ['approvedAt', undefined, 'date?'],
  ['reviewedById'],
  ['approvedById'],
  ['periodKey'],
  ['notes'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const PAYSLIP_ITEM: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['payslipId'],
  ['type'],
  ['label'],
  ['amount', undefined, 'dec'],
];

const PAYMENT: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['payslipId'],
  ['amount', undefined, 'dec'],
  ['paidAt', undefined, 'date'],
  ['method'],
  ['accountId'],
  ['referenceNo'],
  ['note'],
  ['recordedById'],
  ['voidedAt', undefined, 'date?'],
  ['voidedById'],
  ['voidReason'],
  ['journalEntryId'],
  ['reversalJournalEntryId'],
  ['createdAt', undefined, 'date'],
];

function ledgerSpec(): Col[] {
  return [
    ['tenantId', '@.tenant_id'],
    ['id'],
    ['employeeId'],
    ['type', '@.type::text'],
    ['amount', undefined, 'dec'],
    ['reason'],
    ['applicableFrom', undefined, 'date?'],
    ['applicableTo', undefined, 'date?'],
    ['status', '@.status::text'],
    ['payslipId'],
    ['createdById'],
    ['approvedById'],
    ['approvedAt', undefined, 'date?'],
    ['createdAt', undefined, 'date'],
    ['updatedAt', undefined, 'date'],
  ];
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

export interface PayslipSummaryRaw {
  employeeCount: number;
  totalEarnings: string | null;
  totalDeductions: string | null;
  netPay: string | null;
  totalCommission: string | null;
  totalPaid: string | null;
}

export function selectPayrollReads(
  flags: ClosureFlagsService | undefined,
  repository: PayrollDrizzleRepository | undefined,
): { repository: PayrollDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('payroll.reads', tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "payroll.reads" is enabled but DatabaseService is not wired ' +
        'into the payroll/HR module; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export function selectPayrollWrites(
  flags: ClosureFlagsService | undefined,
  repository: PayrollDrizzleRepository | undefined,
): { repository: PayrollDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('payroll.writes' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "payroll.writes" is enabled but DatabaseService is not ' +
        'wired into the payroll/HR module; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/** Packet22-C granular money keys (registry/env = coordinator's). */
export const PAYROLL_MONEY_KEYS = [
  'payroll.generate-pay',
  'payroll.salary-structure',
  'payroll.payment',
  'payroll.ledger',
  'payroll.finalize',
] as const;
export type PayrollMoneyKey = (typeof PAYROLL_MONEY_KEYS)[number];

export function selectPayrollMoney(
  flags: ClosureFlagsService | undefined,
  repository: PayrollDrizzleRepository | undefined,
  key: PayrollMoneyKey,
): { repository: PayrollDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(key as ClosureKey, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into the payroll/HR module; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/** TIMESTAMP(3) bind: Prisma wall-time-as-UTC text, never a JS Date. */
const ts = (d: Date): string => d.toISOString().replace('Z', '');

/**
 * DTO amounts arrive as JS numbers (class-validator @IsNumber).
 * The float has already lost anything past the double, so the
 * exact value of record is its shortest round-trip decimal
 * String(n) — money() rightly rejects the raw number. Rounding
 * happens once, here at the persist boundary.
 */
function exactAmount(n: number): MoneyValue {
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new BadRequestException('amount must be a finite number');
  }
  return roundMoney(String(n));
}
const dec = (v: MoneyInput): string => moneyToString(roundMoney(v));
const sumMoney = (values: MoneyInput[]): MoneyValue =>
  values.reduce<MoneyValue>((s, v) => addMoney(s, v), money('0'));

export interface SalaryStructureInput {
  employeeId: string;
  effectiveFrom?: string;
  basicSalary: number;
  houseAllowance?: number;
  medicalAllowance?: number;
  transportAllowance?: number;
  otherAllowance?: number;
  taxDeduction?: number;
  insuranceDeduction?: number;
  otherDeduction?: number;
}
export interface PayrollPaymentInput {
  payslipId: string;
  amount: number;
  method?: string;
  accountId?: string;
  referenceNo?: string;
  note?: string;
}
export interface LedgerEntryInput {
  employeeId: string;
  type: string;
  amount: number;
  reason: string;
  applicableFrom?: string;
  applicableTo?: string;
}

export class PayrollDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** packet20f 'payroll.writes': draft -> reviewed only. */
  async markPayslipReviewed(
    tenantId: string,
    id: string,
    actorId: string | undefined,
    now: Date,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT status::text AS status FROM "Payslip" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (!rows[0])
          throw new NotFoundException(`Payslip with ID ${id} not found`);
        if (rows[0].status !== 'draft')
          throw new BadRequestException(
            `Invalid transition from "${rows[0].status as string}" to "reviewed"`,
          );
        const updated = await tx.query(
          `UPDATE "Payslip" SET status = 'reviewed', ` +
            `"reviewedAt" = $3::timestamp, "reviewedById" = $4, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2 AND status = 'draft' ` +
            `RETURNING id`,
          [tenantId, id, now.toISOString().replace('Z', ''), actorId ?? null],
        );
        if (!updated[0]) {
          // Lost a race between guard read and conditional update:
          // re-read and surface the same transition error.
          const again = await tx.query(
            `SELECT status::text AS status FROM "Payslip" ` +
              `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, id],
          );
          if (!again[0])
            throw new NotFoundException(`Payslip with ID ${id} not found`);
          throw new BadRequestException(
            `Invalid transition from "${again[0].status as string}" to "reviewed"`,
          );
        }
        const full = await tx.query(
          `SELECT ${cols('p', PAYSLIP)}, ${cols('e', EMPLOYEE, 'emp__')} ` +
            `FROM "Payslip" p LEFT JOIN "Employee" e ` +
            `ON e.id = p."employeeId" AND e.tenant_id = $1 ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        const items = await tx.query(
          `SELECT ${cols('i', PAYSLIP_ITEM)} FROM "PayslipItem" i ` +
            `WHERE i.tenant_id = $1 AND i."payslipId" = $2 ORDER BY i.id ASC`,
          [tenantId, id],
        );
        return {
          ...mapRow(full[0], PAYSLIP),
          items: items.map((r) => mapRow(r, PAYSLIP_ITEM)),
          employee:
            full[0]['emp__id'] == null
              ? null
              : mapRow(full[0], EMPLOYEE, 'emp__'),
        };
      },
      WRITE_OPTIONS,
    );
  }

  async listPayslips(
    tenantId: string,
    page: number,
    perPage: number,
    periodKey?: string,
    employeeId?: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const conds = ['p.tenant_id = $1'];
        if (periodKey) {
          params.push(periodKey);
          conds.push(`p."periodKey" = $${params.length}`);
        }
        if (employeeId) {
          params.push(employeeId);
          conds.push(`p."employeeId" = $${params.length}`);
        }
        const where = conds.join(' AND ');
        const rows = await tx.query(
          `SELECT ${cols('p', PAYSLIP)}, e.id AS "emp__id", ` +
            `e."employeeId" AS "emp__employeeId", ` +
            `e."betterAuthUserId" AS "emp__betterAuthUserId" ` +
            `FROM "Payslip" p LEFT JOIN "Employee" e ` +
            `ON e.id = p."employeeId" AND e.tenant_id = $1 ` +
            `WHERE ${where} ORDER BY p."createdAt" DESC, p.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        const agg = await tx.query(
          `SELECT count(*)::text AS total, ` +
            `count(DISTINCT p."employeeId")::text AS employees, ` +
            `SUM(p."totalEarnings")::text AS earnings, ` +
            `SUM(p."totalDeductions")::text AS deductions, ` +
            `SUM(p."netPay")::text AS net ` +
            `FROM "Payslip" p WHERE ${where}`,
          params,
        );
        const comm = await tx.query(
          `SELECT SUM(i.amount)::text AS amount FROM "PayslipItem" i ` +
            `JOIN "Payslip" p ON p.id = i."payslipId" AND p.tenant_id = $1 ` +
            `WHERE i.tenant_id = $1 AND i.label = 'Commission' ` +
            `AND ${where}`,
          params,
        );
        const paid = await tx.query(
          `SELECT SUM(pay.amount)::text AS amount FROM "PayrollPayment" pay ` +
            `JOIN "Payslip" p ON p.id = pay."payslipId" AND p.tenant_id = $1 ` +
            `WHERE pay.tenant_id = $1 AND pay."voidedAt" IS NULL AND ${where}`,
          params,
        );
        const summaryRaw: PayslipSummaryRaw = {
          employeeCount: Number(agg[0]?.employees ?? 0),
          totalEarnings: (agg[0]?.earnings as string) ?? null,
          totalDeductions: (agg[0]?.deductions as string) ?? null,
          netPay: (agg[0]?.net as string) ?? null,
          totalCommission: (comm[0]?.amount as string) ?? null,
          totalPaid: (paid[0]?.amount as string) ?? null,
        };
        return {
          data: rows.map((r) => ({
            ...mapRow(r, PAYSLIP),
            employee:
              r['emp__id'] == null
                ? null
                : {
                    id: r['emp__id'] as string,
                    employeeId: r['emp__employeeId'] as string,
                    betterAuthUserId: r['emp__betterAuthUserId'] as string,
                  },
          })),
          total: Number(agg[0]?.total ?? 0),
          summaryRaw,
        };
      },
      READ_OPTIONS,
    );
  }

  async findPayslip(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('p', PAYSLIP)}, ${cols('e', EMPLOYEE, 'emp__')} ` +
            `FROM "Payslip" p LEFT JOIN "Employee" e ` +
            `ON e.id = p."employeeId" AND e.tenant_id = $1 ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (!rows[0]) return null;
        const items = await tx.query(
          `SELECT ${cols('i', PAYSLIP_ITEM)} FROM "PayslipItem" i ` +
            `WHERE i.tenant_id = $1 AND i."payslipId" = $2 ORDER BY i.id ASC`,
          [tenantId, id],
        );
        return {
          ...mapRow(rows[0], PAYSLIP),
          items: items.map((r) => mapRow(r, PAYSLIP_ITEM)),
          employee:
            rows[0]['emp__id'] == null
              ? null
              : mapRow(rows[0], EMPLOYEE, 'emp__'),
        };
      },
      READ_OPTIONS,
    );
  }

  private async payments(tx: Tx, tenantId: string, payslipId: string) {
    const rows = await tx.query(
      `SELECT ${cols('pay', PAYMENT)} FROM "PayrollPayment" pay ` +
        `WHERE pay.tenant_id = $1 AND pay."payslipId" = $2 ` +
        `ORDER BY pay."paidAt" DESC, pay.id DESC`,
      [tenantId, payslipId],
    );
    return rows.map((r) => mapRow(r, PAYMENT));
  }

  async getPayments(tenantId: string, payslipId: string) {
    return this.database.withTenant(
      tenantId,
      (tx) => this.payments(tx, tenantId, payslipId),
      READ_OPTIONS,
    );
  }

  /** HrPayments findPayments: existence + payments, one snapshot. */
  async findPayments(tenantId: string, payslipId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT p.id FROM "Payslip" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
          [tenantId, payslipId],
        );
        if (!rows[0]) return null;
        return this.payments(tx, tenantId, payslipId);
      },
      READ_OPTIONS,
    );
  }

  async activeStructure(tenantId: string, employeeId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('s', STRUCTURE)} FROM "SalaryStructure" s ` +
            `WHERE s.tenant_id = $1 AND s."employeeId" = $2 ` +
            `AND s."isActive" = true ORDER BY s.id ASC LIMIT 1`,
          [tenantId, employeeId],
        );
        return rows[0] ? mapRow(rows[0], STRUCTURE) : null;
      },
      READ_OPTIONS,
    );
  }

  private async structures(tx: Tx, tenantId: string, employeeId: string) {
    const rows = await tx.query(
      `SELECT ${cols('s', STRUCTURE)} FROM "SalaryStructure" s ` +
        `WHERE s.tenant_id = $1 AND s."employeeId" = $2 ` +
        `ORDER BY s."effectiveFrom" DESC, s.id DESC`,
      [tenantId, employeeId],
    );
    return rows.map((r) => mapRow(r, STRUCTURE));
  }

  async structureHistory(tenantId: string, employeeId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT e.id FROM "Employee" e WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, employeeId],
        );
        if (!rows[0]) return null;
        return this.structures(tx, tenantId, employeeId);
      },
      READ_OPTIONS,
    );
  }

  async employeeSummary(tenantId: string, employeeId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const empRows = await tx.query(
          `SELECT ${cols('e', EMPLOYEE)} FROM "Employee" e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, employeeId],
        );
        if (!empRows[0]) return null;
        const structures = await this.structures(tx, tenantId, employeeId);
        const currentStructure = structures.find((s) => s.isActive) ?? null;
        const recent = await tx.query(
          `SELECT p.id, p."periodKey", p."netPay"::text AS "netPay", ` +
            `p.status::text AS status FROM "Payslip" p ` +
            `WHERE p.tenant_id = $1 AND p."employeeId" = $2 ` +
            `ORDER BY p."createdAt" DESC, p.id DESC LIMIT 6`,
          [tenantId, employeeId],
        );
        const settled = await tx.query(
          `SELECT p.id, p."netPay"::text AS "netPay" FROM "Payslip" p ` +
            `WHERE p.tenant_id = $1 AND p."employeeId" = $2 ` +
            `AND p.status::text IN ('approved', 'partially_paid', 'paid') ` +
            `ORDER BY p.id ASC`,
          [tenantId, employeeId],
        );
        const settledIds = settled.map((r) => r.id as string);
        const payRows =
          settledIds.length === 0
            ? []
            : await tx.query(
                `SELECT pay."payslipId", pay.amount::text AS amount ` +
                  `FROM "PayrollPayment" pay WHERE pay.tenant_id = $1 ` +
                  `AND pay."payslipId" = ANY($2) ORDER BY pay.id ASC`,
                [tenantId, settledIds],
              );
        const paidAgg = await tx.query(
          `SELECT SUM(pay.amount)::text AS amount FROM "PayrollPayment" pay ` +
            `JOIN "Payslip" p ON p.id = pay."payslipId" AND p.tenant_id = $1 ` +
            `WHERE pay.tenant_id = $1 AND p."employeeId" = $2`,
          [tenantId, employeeId],
        );
        return {
          employee: mapRow(empRows[0], EMPLOYEE),
          currentStructure,
          structures,
          recentPayslips: recent.map((r) => ({
            id: r.id as string,
            periodKey: r.periodKey as string | null,
            netPay: new Prisma.Decimal(r.netPay as string),
            status: r.status as string,
          })),
          settledPayslips: settled.map((r) => ({
            id: r.id as string,
            netPay: new Prisma.Decimal(r.netPay as string),
            payments: payRows
              .filter((pay) => pay.payslipId === r.id)
              .map((pay) => ({
                amount: new Prisma.Decimal(pay.amount as string),
              })),
          })),
          paidAmount: (paidAgg[0]?.amount as string) ?? null,
        };
      },
      READ_OPTIONS,
    );
  }

  private async ledgerList(
    tenantId: string,
    table: 'EmployeeEarning' | 'EmployeeDeduction',
    page: number,
    perPage: number,
    employeeId?: string,
    status?: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const conds = ['l.tenant_id = $1'];
        if (employeeId) {
          params.push(employeeId);
          conds.push(`l."employeeId" = $${params.length}`);
        }
        if (status) {
          params.push(status);
          conds.push(`l.status::text = $${params.length}`);
        }
        const where = conds.join(' AND ');
        const spec = ledgerSpec();
        const rows = await tx.query(
          `SELECT ${cols('l', spec)} FROM "${table}" l WHERE ${where} ` +
            `ORDER BY l."createdAt" DESC, l.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "${table}" l WHERE ${where}`,
          params,
        );
        return {
          data: rows.map((r) => mapRow(r, spec)),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  listEarnings(
    tenantId: string,
    page: number,
    perPage: number,
    employeeId?: string,
    status?: string,
  ) {
    return this.ledgerList(
      tenantId,
      'EmployeeEarning',
      page,
      perPage,
      employeeId,
      status,
    );
  }

  listDeductions(
    tenantId: string,
    page: number,
    perPage: number,
    employeeId?: string,
    status?: string,
  ) {
    return this.ledgerList(
      tenantId,
      'EmployeeDeduction',
      page,
      perPage,
      employeeId,
      status,
    );
  }

  // ── Packet22-C money closures ──────────────────────────────────

  /** 'payroll.salary-structure': close active + create + mirror, one tx. */
  async setSalaryStructureMoney(
    tenantId: string,
    dto: SalaryStructureInput,
    actorId?: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        // Employee row lock serializes concurrent structure swaps
        // (legacy: two racers could both leave an active row).
        const emp = await tx.query(
          `SELECT e."joiningDate" AT TIME ZONE 'UTC' AS "joiningDate" ` +
            `FROM "Employee" e WHERE e.tenant_id = $1 AND e.id = $2 ` +
            `LIMIT 1 FOR UPDATE OF e`,
          [tenantId, dto.employeeId],
        );
        if (!emp[0])
          throw new NotFoundException(
            `Employee with ID ${dto.employeeId} not found`,
          );
        if (!dto.effectiveFrom)
          throw new BadRequestException('effectiveFrom is required');
        const effectiveFrom = toDhakaDateOnly(dto.effectiveFrom);
        if (Number.isNaN(effectiveFrom.getTime()))
          throw new BadRequestException('effectiveFrom is not a valid date');
        const joining = emp[0].joiningDate as Date;
        if (dhakaDateString(effectiveFrom) < dhakaDateString(joining))
          throw new BadRequestException(
            'effectiveFrom cannot be before the employee joining date',
          );

        const basic = exactAmount(dto.basicSalary);
        const house = exactAmount(dto.houseAllowance || 0);
        const medical = exactAmount(dto.medicalAllowance || 0);
        const transport = exactAmount(dto.transportAllowance || 0);
        const other = exactAmount(dto.otherAllowance || 0);
        const tax = exactAmount(dto.taxDeduction || 0);
        const insurance = exactAmount(dto.insuranceDeduction || 0);
        const otherDed = exactAmount(dto.otherDeduction || 0);
        const totalEarnings = sumMoney([
          basic,
          house,
          medical,
          transport,
          other,
        ]);
        const totalDeductions = sumMoney([tax, insurance, otherDed]);
        const netSalary = subMoney(totalEarnings, totalDeductions);
        const effectiveTo = new Date(
          effectiveFrom.getTime() - 24 * 60 * 60 * 1000,
        );
        const now = ts(new Date());

        await tx.query(
          `UPDATE "SalaryStructure" SET "isActive" = false, ` +
            `"effectiveTo" = $3::timestamp, "updatedAt" = $4::timestamp ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2 AND "isActive" = true`,
          [tenantId, dto.employeeId, ts(effectiveTo), now],
        );
        const rows = await tx.query(
          `INSERT INTO "SalaryStructure" (tenant_id, id, "employeeId", ` +
            `"basicSalary", "houseAllowance", "medicalAllowance", ` +
            `"transportAllowance", "otherAllowance", "taxDeduction", ` +
            `"insuranceDeduction", "otherDeduction", "totalEarnings", ` +
            `"totalDeductions", "netSalary", "effectiveFrom", ` +
            `"effectiveTo", "isActive", "createdById", "createdAt", ` +
            `"updatedAt") VALUES ($1, $2, $3, $4::numeric, $5::numeric, ` +
            `$6::numeric, $7::numeric, $8::numeric, $9::numeric, ` +
            `$10::numeric, $11::numeric, $12::numeric, $13::numeric, ` +
            `$14::numeric, $15::timestamp, NULL, true, $16, ` +
            `$17::timestamp, $17::timestamp) ` +
            `RETURNING ${returningCols(STRUCTURE)}`,
          [
            tenantId,
            randomUUID(),
            dto.employeeId,
            dec(basic),
            dec(house),
            dec(medical),
            dec(transport),
            dec(other),
            dec(tax),
            dec(insurance),
            dec(otherDed),
            dec(totalEarnings),
            dec(totalDeductions),
            dec(netSalary),
            ts(effectiveFrom),
            actorId ?? null,
            now,
          ],
        );
        await tx.query(
          `UPDATE "Employee" SET salary = $3::numeric, ` +
            `"updatedAt" = $4::timestamp ` +
            `WHERE tenant_id = $1 AND id = $2`,
          [tenantId, dto.employeeId, dec(netSalary), now],
        );
        return mapRow(rows[0], STRUCTURE);
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * 'payroll.generate-pay': guard + snapshot reads + payslip/items
   * + commission claims in ONE tx under the employee row lock.
   * Exactly-once: [employeeId, periodKey] unique (23505 ->
   * Conflict); commission rows locked FOR UPDATE and claim-count
   * asserted, so a claimed earning can never feed two payslips.
   */
  async generatePayslipMoney(
    tenantId: string,
    employeeId: string,
    periodStart: Date,
    periodEnd: Date,
    periodKey: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const empRows = await tx.query(
          `SELECT ${cols('e', EMPLOYEE)} FROM "Employee" e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1 FOR UPDATE OF e`,
          [tenantId, employeeId],
        );
        if (!empRows[0])
          throw new NotFoundException(
            `Employee with ID ${employeeId} not found`,
          );
        const employee = mapRow(empRows[0], EMPLOYEE);

        const structRows = await tx.query(
          `SELECT ${cols('s', STRUCTURE)} FROM "SalaryStructure" s ` +
            `WHERE s.tenant_id = $1 AND s."employeeId" = $2 ` +
            `AND s."isActive" = true AND s."effectiveFrom" <= $3::timestamp ` +
            `AND (s."effectiveTo" IS NULL OR s."effectiveTo" >= $4::timestamp) ` +
            `ORDER BY s.id ASC LIMIT 1`,
          [tenantId, employeeId, ts(periodEnd), ts(periodStart)],
        );
        if (!structRows[0])
          throw new BadRequestException(
            'No active salary structure for this period',
          );
        const structure = mapRow(structRows[0], STRUCTURE);

        const existing = await tx.query(
          `SELECT p.id FROM "Payslip" p WHERE p.tenant_id = $1 ` +
            `AND p."employeeId" = $2 AND p."periodKey" = $3 LIMIT 1`,
          [tenantId, employeeId, periodKey],
        );
        if (existing[0])
          throw new ConflictException('Payslip already exists for this period');

        // Pro-rata ratio: exact division of integer ms spans,
        // clamped 0..1, same tenure semantics as the legacy float.
        const spanMs = periodEnd.getTime() - periodStart.getTime();
        const effectiveStartMs = Math.max(
          (employee.joiningDate as Date).getTime(),
          periodStart.getTime(),
        );
        let ratio = money('1');
        if (spanMs > 0) {
          ratio = divMoney(
            String(periodEnd.getTime() - effectiveStartMs),
            String(spanMs),
          );
          if (ratio.isNegative()) ratio = money('0');
          if (ratio.isGreaterThan(1)) ratio = money('1');
        }

        const ledgerWindow =
          `l.tenant_id = $1 AND l."employeeId" = $2 ` +
          `AND l.status::text = 'approved' ` +
          `AND (l."applicableFrom" IS NULL OR l."applicableFrom" <= $3::timestamp) ` +
          `AND (l."applicableTo" IS NULL OR l."applicableTo" >= $4::timestamp)`;
        const windowParams = [
          tenantId,
          employeeId,
          ts(periodEnd),
          ts(periodStart),
        ];
        const earnings = await tx.query(
          `SELECT l.type::text AS type, l.amount::text AS amount, l.reason ` +
            `FROM "EmployeeEarning" l WHERE ${ledgerWindow} ORDER BY l.id ASC`,
          windowParams,
        );
        const deductions = await tx.query(
          `SELECT l.type::text AS type, l.amount::text AS amount, l.reason ` +
            `FROM "EmployeeDeduction" l WHERE ${ledgerWindow} ORDER BY l.id ASC`,
          windowParams,
        );
        const commissionV1 = await tx.query(
          `SELECT c.id, c.amount::text AS amount FROM "CommissionEarning" c ` +
            `WHERE c.tenant_id = $1 AND c."employeeId" = $2 ` +
            `AND c.status::text = 'approved' AND c."payslipId" IS NULL ` +
            `AND c."createdAt" >= $3::timestamp AND c."createdAt" <= $4::timestamp ` +
            `AND NOT EXISTS (SELECT 1 FROM "CommissionReversal" r ` +
            `WHERE r.tenant_id = $1 AND r."commissionEarningId" = c.id) ` +
            `ORDER BY c.id ASC FOR UPDATE OF c`,
          [tenantId, employeeId, ts(periodStart), ts(periodEnd)],
        );
        const commissionV2 = await tx.query(
          `SELECT c.id, c.amount::text AS amount, ` +
            `COALESCE((SELECT SUM(r.amount) FROM "CommissionReversalV2" r ` +
            `WHERE r.tenant_id = $1 AND r."ledgerId" = c.id), 0)::text AS reversed ` +
            `FROM "CommissionLedgerV2" c ` +
            `WHERE c.tenant_id = $1 AND c."employeeId" = $2 ` +
            `AND c.status::text = 'approved' AND c."payslipId" IS NULL ` +
            `AND c."qualifiedAt" >= $3::timestamp AND c."qualifiedAt" <= $4::timestamp ` +
            `ORDER BY c.id ASC FOR UPDATE OF c`,
          [tenantId, employeeId, ts(periodStart), ts(periodEnd)],
        );

        type Item = { type: string; label: string; amount: MoneyValue };
        const prorated: Item[] = (
          [
            ['Basic Salary', structure.basicSalary],
            ['House Allowance', structure.houseAllowance],
            ['Medical Allowance', structure.medicalAllowance],
            ['Transport Allowance', structure.transportAllowance],
            ['Other Allowance', structure.otherAllowance],
          ] as const
        ).map(([label, amount]) => ({
          type: 'earnings',
          label,
          // Rounding-once: each prorated item is a persist boundary.
          amount: roundMoney(mulMoney(amount.toString(), ratio)),
        }));
        const structureDeductions: Item[] = (
          [
            ['Tax', structure.taxDeduction],
            ['Insurance', structure.insuranceDeduction],
            ['Other Deduction', structure.otherDeduction],
          ] as const
        ).map(([label, amount]) => ({
          type: 'deductions',
          label,
          amount: money(amount.toString()),
        }));
        const ledgerEarningItems: Item[] = earnings.map((e) => ({
          type: 'earnings',
          label: (e.reason as string) || (e.type as string),
          amount: money(e.amount as string),
        }));
        const ledgerDeductionItems: Item[] = deductions.map((d) => ({
          type: 'deductions',
          label: (d.reason as string) || (d.type as string),
          amount: money(d.amount as string),
        }));
        const commissionItems: Item[] = commissionV1.map((c) => ({
          type: 'earnings',
          label: 'Commission',
          amount: money(c.amount as string),
        }));
        const v2Items: Item[] = commissionV2
          .map((row) => ({
            net: roundMoney(
              subMoney(row.amount as string, row.reversed as string),
            ),
          }))
          .filter((r) => r.net.isGreaterThan(0))
          .map((r) => ({
            type: 'earnings',
            label: 'Commission',
            amount: r.net,
          }));

        const grossEarnings = sumMoney([
          ...prorated.map((i) => i.amount),
          ...ledgerEarningItems.map((i) => i.amount),
          ...commissionItems.map((i) => i.amount),
          ...v2Items.map((i) => i.amount),
        ]);
        const totalDeductions = sumMoney([
          ...structureDeductions.map((i) => i.amount),
          ...ledgerDeductionItems.map((i) => i.amount),
        ]);
        const netPay = roundMoney(subMoney(grossEarnings, totalDeductions));
        const items: Item[] = [
          ...prorated,
          ...structureDeductions,
          ...ledgerEarningItems,
          ...ledgerDeductionItems,
          ...commissionItems,
          ...v2Items,
        ];

        const payslipId = randomUUID();
        const now = ts(new Date());
        let payslipRows: Row[];
        try {
          payslipRows = await tx.query(
            `INSERT INTO "Payslip" (tenant_id, id, "employeeId", ` +
              `"periodStart", "periodEnd", "periodKey", "totalEarnings", ` +
              `"totalDeductions", "netPay", status, "generatedAt", ` +
              `"createdAt", "updatedAt") VALUES ($1, $2, $3, ` +
              `$4::timestamp, $5::timestamp, $6, $7::numeric, ` +
              `$8::numeric, $9::numeric, 'draft', $10::timestamp, ` +
              `$10::timestamp, $10::timestamp) ` +
              `RETURNING ${returningCols(PAYSLIP)}`,
            [
              tenantId,
              payslipId,
              employeeId,
              ts(periodStart),
              ts(periodEnd),
              periodKey,
              dec(grossEarnings),
              dec(totalDeductions),
              dec(netPay),
              now,
            ],
          );
        } catch (err) {
          if ((err as { code?: string })?.code === '23505') {
            throw new ConflictException(
              'Payslip already exists for this period',
            );
          }
          throw err;
        }

        const itemRows = items.map((item) => ({
          tenantId,
          id: randomUUID(),
          payslipId,
          type: item.type,
          label: item.label,
          amount: new Prisma.Decimal(dec(item.amount)),
        }));
        if (itemRows.length > 0) {
          const params: unknown[] = [tenantId];
          for (const r of itemRows)
            params.push(r.id, payslipId, r.type, r.label, r.amount.toString());
          const flat = itemRows
            .map((_, i) => {
              const b = i * 5 + 2;
              return `($1, $${b}, $${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::numeric)`;
            })
            .join(', ');
          await tx.query(
            `INSERT INTO "PayslipItem" (tenant_id, id, "payslipId", type, label, amount) VALUES ${flat}`,
            params,
          );
        }

        // Snapshot claim, count-asserted: every earning that fed
        // this payslip must be claimed by it, or the tx rolls back.
        for (const [table, rows] of [
          ['CommissionLedgerV2', commissionV2],
          ['CommissionEarning', commissionV1],
        ] as const) {
          if (rows.length === 0) continue;
          const ids = rows.map((r) => r.id as string);
          const claimed = await tx.query(
            `UPDATE "${table}" SET "payslipId" = $3 ` +
              `WHERE tenant_id = $1 AND id = ANY($2) AND "payslipId" IS NULL ` +
              `RETURNING id`,
            [tenantId, ids, payslipId],
          );
          if (claimed.length !== ids.length) {
            throw new ConflictException(
              'Payslip already exists for this period',
            );
          }
        }

        return {
          ...mapRow(payslipRows[0], PAYSLIP),
          items: itemRows,
          employee,
        };
      },
      WRITE_OPTIONS,
    );
  }

  /** Full payslip+items+employee inside an open tx (finalize return). */
  private async payslipBundle(tx: Tx, tenantId: string, id: string) {
    const full = await tx.query(
      `SELECT ${cols('p', PAYSLIP)}, ${cols('e', EMPLOYEE, 'emp__')} ` +
        `FROM "Payslip" p LEFT JOIN "Employee" e ` +
        `ON e.id = p."employeeId" AND e.tenant_id = $1 ` +
        `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
      [tenantId, id],
    );
    const items = await tx.query(
      `SELECT ${cols('i', PAYSLIP_ITEM)} FROM "PayslipItem" i ` +
        `WHERE i.tenant_id = $1 AND i."payslipId" = $2 ORDER BY i.id ASC`,
      [tenantId, id],
    );
    return {
      payslip: mapRow(full[0], PAYSLIP),
      items: items.map((r) => mapRow(r, PAYSLIP_ITEM)),
      employee:
        full[0]['emp__id'] == null ? null : mapRow(full[0], EMPLOYEE, 'emp__'),
    };
  }

  /** Salaries category id, creating the fallback row race-safely. */
  private async salariesCategoryId(tx: Tx, tenantId: string): Promise<string> {
    const found = await tx.query(
      `SELECT id FROM expense_categories WHERE tenant_id = $1 AND slug = 'salaries' LIMIT 1`,
      [tenantId],
    );
    if (found[0]) return found[0].id as string;
    const now = ts(new Date());
    const created = await tx.query(
      `INSERT INTO expense_categories (tenant_id, id, name, slug, ` +
        `description, color, "expenseKind", "isActive", "sortOrder", ` +
        `"createdAt", "updatedAt") VALUES ($1, $2, 'Salaries', ` +
        `'salaries', 'Salaries and payroll compensation', '#3B82F6', ` +
        `'fixed', true, 3, $3::timestamp, $3::timestamp) ` +
        `ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id`,
      [tenantId, randomUUID(), now],
    );
    if (created[0]) return created[0].id as string;
    const raced = await tx.query(
      `SELECT id FROM expense_categories WHERE tenant_id = $1 AND slug = 'salaries' LIMIT 1`,
      [tenantId],
    );
    return raced[0].id as string;
  }

  /**
   * Compensation-expense post, exact: salary cost excludes
   * Commission items (they post their own accrual expense).
   * Exactly-once via (tenant, sourceType, sourceId) unique.
   */
  private async postSalaryExpense(
    tx: Tx,
    tenantId: string,
    payslip: { id: string; periodKey: string | null; totalEarnings: unknown },
    items: { type: string; label: string; amount: unknown }[],
    when: Date,
  ): Promise<void> {
    const commission = sumMoney(
      items
        .filter((i) => i.type === 'earnings' && i.label === 'Commission')
        .map((i) => String(i.amount)),
    );
    const amount = roundMoney(
      subMoney(String(payslip.totalEarnings), commission),
    );
    if (!amount.isGreaterThan(0)) return;
    const categoryId = await this.salariesCategoryId(tx, tenantId);
    const now = ts(new Date());
    await tx.query(
      `INSERT INTO "Expense" (tenant_id, id, description, "categoryId", ` +
        `amount, "taxAmount", "expenseDate", "sourceType", "sourceId", ` +
        `"createdBy", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ` +
        `$5::numeric, 0, $6::timestamp, 'payroll', $7, 'system', ` +
        `$8::timestamp, $8::timestamp) ` +
        `ON CONFLICT (tenant_id, "sourceType", "sourceId") DO NOTHING`,
      [
        tenantId,
        randomUUID(),
        `Salary — ${payslip.periodKey ?? payslip.id}`,
        categoryId,
        dec(amount),
        ts(when),
        payslip.id,
        now,
      ],
    );
  }

  private async reverseSalaryExpense(
    tx: Tx,
    tenantId: string,
    payslip: { id: string; periodKey: string | null },
    when: Date,
  ): Promise<void> {
    const original = await tx.query(
      `SELECT amount::text AS amount FROM "Expense" ` +
        `WHERE tenant_id = $1 AND "sourceType" = 'payroll' AND "sourceId" = $2 LIMIT 1`,
      [tenantId, payslip.id],
    );
    if (!original[0]) return;
    const categoryId = await this.salariesCategoryId(tx, tenantId);
    const amount = roundMoney(
      money(original[0].amount as string)
        .abs()
        .negated(),
    );
    const now = ts(new Date());
    await tx.query(
      `INSERT INTO "Expense" (tenant_id, id, description, "categoryId", ` +
        `amount, "taxAmount", "expenseDate", "sourceType", "sourceId", ` +
        `"createdBy", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ` +
        `$5::numeric, 0, $6::timestamp, 'payroll_reversal', $7, 'system', ` +
        `$8::timestamp, $8::timestamp) ` +
        `ON CONFLICT (tenant_id, "sourceType", "sourceId") DO NOTHING`,
      [
        tenantId,
        randomUUID(),
        `Salary reversal — ${payslip.periodKey ?? payslip.id}`,
        categoryId,
        dec(amount),
        ts(when),
        payslip.id,
        now,
      ],
    );
  }

  /** 'payroll.finalize': approvePayslip draft -> paid + expense. */
  async approvePayslipMoney(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT status::text AS status FROM "Payslip" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
          [tenantId, id],
        );
        if (!rows[0])
          throw new NotFoundException(`Payslip with ID ${id} not found`);
        if (rows[0].status !== 'draft')
          throw new BadRequestException(
            `Cannot approve payslip with status "${rows[0].status as string}"`,
          );
        const now = new Date();
        await tx.query(
          `UPDATE "Payslip" SET status = 'paid', "paidAt" = $3::timestamp, ` +
            `"updatedAt" = $3::timestamp WHERE tenant_id = $1 AND id = $2`,
          [tenantId, id, ts(now)],
        );
        const bundle = await this.payslipBundle(tx, tenantId, id);
        await this.postSalaryExpense(
          tx,
          tenantId,
          bundle.payslip,
          bundle.items,
          now,
        );
        return {
          ...bundle.payslip,
          items: bundle.items,
          employee: bundle.employee,
        };
      },
      WRITE_OPTIONS,
    );
  }

  /** 'payroll.finalize': setStatus approved/cancelled + expense leg. */
  async setStatusMoney(
    tenantId: string,
    id: string,
    status: 'approved' | 'cancelled',
    actorId?: string,
  ) {
    const allowed: Record<string, string[]> = {
      approved: ['reviewed'],
      cancelled: ['draft', 'reviewed'],
    };
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT status::text AS status FROM "Payslip" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
          [tenantId, id],
        );
        if (!rows[0])
          throw new NotFoundException(`Payslip with ID ${id} not found`);
        if (!allowed[status].includes(rows[0].status as string))
          throw new BadRequestException(
            `Invalid transition from "${rows[0].status as string}" to "${status}"`,
          );
        const now = new Date();
        if (status === 'approved') {
          await tx.query(
            `UPDATE "Payslip" SET status = 'approved', ` +
              `"approvedAt" = $3::timestamp, "approvedById" = $4, ` +
              `"updatedAt" = $3::timestamp WHERE tenant_id = $1 AND id = $2`,
            [tenantId, id, ts(now), actorId ?? null],
          );
        } else {
          await tx.query(
            `UPDATE "Payslip" SET status = 'cancelled', ` +
              `"updatedAt" = $3::timestamp WHERE tenant_id = $1 AND id = $2`,
            [tenantId, id, ts(now)],
          );
        }
        const bundle = await this.payslipBundle(tx, tenantId, id);
        if (status === 'approved') {
          await this.postSalaryExpense(
            tx,
            tenantId,
            bundle.payslip,
            bundle.items,
            now,
          );
        } else {
          await this.reverseSalaryExpense(tx, tenantId, bundle.payslip, now);
        }
        return {
          ...bundle.payslip,
          items: bundle.items,
          employee: bundle.employee,
        };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * 'payroll.payment': create under the payslip row lock — guard,
   * live-sum, gateway/account resolution and status flip in one
   * tx (legacy read the guard outside its tx: concurrent payments
   * could overpay). Journal posting remains post-commit, as today.
   */
  async createPaymentMoney(
    tenantId: string,
    dto: PayrollPaymentInput,
    actorId?: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const slipRows = await tx.query(
          `SELECT ${cols('p', PAYSLIP)} FROM "Payslip" p ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1 FOR UPDATE OF p`,
          [tenantId, dto.payslipId],
        );
        if (!slipRows[0])
          throw new NotFoundException(
            `Payslip with ID ${dto.payslipId} not found`,
          );
        const payslip = mapRow(slipRows[0], PAYSLIP);
        if (['draft', 'reviewed', 'cancelled'].includes(payslip.status))
          throw new BadRequestException(
            'Payslip must be approved before payment',
          );
        const amount = exactAmount(dto.amount);
        const agg = await tx.query(
          `SELECT COALESCE(SUM(amount), 0)::text AS amount ` +
            `FROM "PayrollPayment" WHERE tenant_id = $1 ` +
            `AND "payslipId" = $2 AND "voidedAt" IS NULL`,
          [tenantId, dto.payslipId],
        );
        const paidSoFar = money(agg[0].amount as string);
        const netPay = money(String(payslip.netPay));
        if (addMoney(paidSoFar, amount).isGreaterThan(netPay))
          throw new BadRequestException('Payment exceeds net pay');

        let gatewayAccountId: string | null = null;
        if (dto.method) {
          if (!String(dto.method).trim())
            throw new BadRequestException('Payment gateway is required');
          const gw = await tx.query(
            `SELECT "accountId" FROM "PaymentGateway" ` +
              `WHERE tenant_id = $1 AND code = $2 LIMIT 1`,
            [tenantId, dto.method],
          );
          if (!gw[0])
            throw new BadRequestException(
              `Unknown payment gateway "${dto.method}". Configure it in Settings → Payment Gateways.`,
            );
          gatewayAccountId = (gw[0].accountId as string) ?? null;
        }
        let accountId: string | null = gatewayAccountId;
        if (dto.accountId) {
          const acct = await tx.query(
            `SELECT id, name, type::text AS type, "isGroup", "isActive" ` +
              `FROM "Account" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, dto.accountId],
          );
          if (!acct[0])
            throw new NotFoundException(`Account ${dto.accountId} not found`);
          if (
            acct[0].type !== 'asset' ||
            acct[0].isGroup !== false ||
            acct[0].isActive !== true
          )
            throw new BadRequestException(
              `Account "${acct[0].name as string}" is not an active, non-group Asset account (Cash/Bank)`,
            );
          accountId = dto.accountId;
        }

        const now = ts(new Date());
        const payRows = await tx.query(
          `INSERT INTO "PayrollPayment" (tenant_id, id, "payslipId", ` +
            `amount, "paidAt", method, "accountId", "referenceNo", note, ` +
            `"recordedById", "createdAt") VALUES ($1, $2, $3, ` +
            `$4::numeric, $5::timestamp, $6, $7, $8, $9, $10, ` +
            `$5::timestamp) RETURNING ${returningCols(PAYMENT)}`,
          [
            tenantId,
            randomUUID(),
            dto.payslipId,
            dec(amount),
            now,
            dto.method ?? null,
            accountId,
            dto.referenceNo ?? null,
            dto.note ?? null,
            actorId ?? null,
          ],
        );
        const totalPaid = addMoney(paidSoFar, amount);
        const paid = totalPaid.isGreaterThanOrEqualTo(netPay);
        const updatedRows = await tx.query(
          paid
            ? `UPDATE "Payslip" SET status = 'paid', "paidAt" = $3::timestamp, ` +
                `"updatedAt" = $3::timestamp WHERE tenant_id = $1 AND id = $2 ` +
                `RETURNING ${returningCols(PAYSLIP)}`
            : `UPDATE "Payslip" SET status = 'partially_paid', ` +
                `"updatedAt" = $3::timestamp WHERE tenant_id = $1 AND id = $2 ` +
                `RETURNING ${returningCols(PAYSLIP)}`,
          [tenantId, dto.payslipId, now],
        );
        return {
          payment: mapRow(payRows[0], PAYMENT),
          payslip: mapRow(updatedRows[0], PAYSLIP),
        };
      },
      WRITE_OPTIONS,
    );
  }

  /** 'payroll.payment': void + status recompute, payslip-locked. */
  async voidPaymentMoney(
    tenantId: string,
    payslipId: string,
    paymentId: string,
    reason: string,
    actorId?: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const slipRows = await tx.query(
          `SELECT ${cols('p', PAYSLIP)} FROM "Payslip" p ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1 FOR UPDATE OF p`,
          [tenantId, payslipId],
        );
        if (!slipRows[0])
          throw new NotFoundException(`Payslip with ID ${payslipId} not found`);
        const payslip = mapRow(slipRows[0], PAYSLIP);
        const payRows = await tx.query(
          `SELECT ${cols('pay', PAYMENT)} FROM "PayrollPayment" pay ` +
            `WHERE pay.tenant_id = $1 AND pay.id = $2 LIMIT 1 FOR UPDATE OF pay`,
          [tenantId, paymentId],
        );
        if (!payRows[0] || payRows[0].payslipId !== payslipId)
          throw new NotFoundException(`Payment with ID ${paymentId} not found`);
        if (payRows[0].voidedAt)
          throw new BadRequestException('Payment is already voided');

        const now = ts(new Date());
        const voidedRows = await tx.query(
          `UPDATE "PayrollPayment" SET "voidedAt" = $3::timestamp, ` +
            `"voidedById" = $4, "voidReason" = $5 ` +
            `WHERE tenant_id = $1 AND id = $2 AND "voidedAt" IS NULL ` +
            `RETURNING ${returningCols(PAYMENT)}`,
          [tenantId, paymentId, now, actorId ?? null, reason],
        );
        if (!voidedRows[0])
          throw new BadRequestException('Payment is already voided');
        const agg = await tx.query(
          `SELECT COALESCE(SUM(amount), 0)::text AS amount ` +
            `FROM "PayrollPayment" WHERE tenant_id = $1 ` +
            `AND "payslipId" = $2 AND "voidedAt" IS NULL`,
          [tenantId, payslipId],
        );
        const totalValid = money(agg[0].amount as string);
        const netPay = money(String(payslip.netPay));
        const status = totalValid.isGreaterThanOrEqualTo(netPay)
          ? 'paid'
          : totalValid.isGreaterThan(0)
            ? 'partially_paid'
            : 'approved';
        const updatedRows = await tx.query(
          `UPDATE "Payslip" SET status = $3, ` +
            `"paidAt" = ${status === 'paid' ? '$4::timestamp' : 'NULL'}, ` +
            `"updatedAt" = $4::timestamp WHERE tenant_id = $1 AND id = $2 ` +
            `RETURNING ${returningCols(PAYSLIP)}`,
          [tenantId, payslipId, status, now],
        );
        return {
          payment: mapRow(voidedRows[0], PAYMENT),
          payslip: mapRow(updatedRows[0], PAYSLIP),
        };
      },
      WRITE_OPTIONS,
    );
  }

  /** 'payroll.ledger': create earning/deduction (draft). */
  async createLedgerMoney(
    tenantId: string,
    kind: 'earning' | 'deduction',
    dto: LedgerEntryInput,
    actorId?: string,
  ) {
    const table = kind === 'earning' ? 'EmployeeEarning' : 'EmployeeDeduction';
    const spec = ledgerSpec();
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const emp = await tx.query(
          `SELECT id FROM "Employee" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, dto.employeeId],
        );
        if (!emp[0]) throw new NotFoundException('Employee not found');
        const now = ts(new Date());
        const rows = await tx.query(
          `INSERT INTO "${table}" (tenant_id, id, "employeeId", type, ` +
            `amount, reason, "applicableFrom", "applicableTo", status, ` +
            `"createdById", "createdAt", "updatedAt") VALUES ($1, $2, $3, ` +
            `$4, $5::numeric, $6, $7::timestamp, $8::timestamp, 'draft', ` +
            `$9, $10::timestamp, $10::timestamp) ` +
            `RETURNING ${returningCols(spec)}`,
          [
            tenantId,
            randomUUID(),
            dto.employeeId,
            dto.type,
            dec(exactAmount(dto.amount)),
            dto.reason,
            dto.applicableFrom ? ts(new Date(dto.applicableFrom)) : null,
            dto.applicableTo ? ts(new Date(dto.applicableTo)) : null,
            actorId ?? null,
            now,
          ],
        );
        return mapRow(rows[0], spec);
      },
      WRITE_OPTIONS,
    );
  }

  /** 'payroll.ledger': approve, conditional on draft (race-safe). */
  async approveLedgerMoney(
    tenantId: string,
    kind: 'earning' | 'deduction',
    id: string,
    actorId?: string,
  ) {
    const table = kind === 'earning' ? 'EmployeeEarning' : 'EmployeeDeduction';
    const label = kind === 'earning' ? 'Earning' : 'Deduction';
    const spec = ledgerSpec();
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT status::text AS status FROM "${table}" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
          [tenantId, id],
        );
        if (!rows[0]) throw new NotFoundException(`${label} not found`);
        if (rows[0].status !== 'draft')
          throw new BadRequestException(
            `Cannot approve ${kind} with status "${rows[0].status as string}"`,
          );
        const now = ts(new Date());
        const updated = await tx.query(
          `UPDATE "${table}" SET status = 'approved', ` +
            `"approvedById" = $3, "approvedAt" = $4::timestamp, ` +
            `"updatedAt" = $4::timestamp ` +
            `WHERE tenant_id = $1 AND id = $2 AND status = 'draft' ` +
            `RETURNING ${returningCols(spec)}`,
          [tenantId, id, actorId ?? null, now],
        );
        if (!updated[0])
          throw new BadRequestException(
            `Cannot approve ${kind} with status "${rows[0].status as string}"`,
          );
        return mapRow(updated[0], spec);
      },
      WRITE_OPTIONS,
    );
  }
}
