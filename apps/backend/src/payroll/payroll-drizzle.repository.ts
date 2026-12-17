import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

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
 * EXCLUSIONS — stay on Prisma: payslip generation and its guard/
 * ledger/commission reads, approvePayslip + setStatus
 * approved/cancelled (compensation-expense post/reverse,
 * exactly-once money), setSalaryStructure (salary amounts),
 * payment create/void, ledger create/approve. Every money
 * write stays Prisma; no write closure is split.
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
}
