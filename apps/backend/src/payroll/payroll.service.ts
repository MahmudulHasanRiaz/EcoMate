import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
  Inject,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  PayrollDrizzleRepository,
  selectPayrollMoney,
  selectPayrollReads,
  selectPayrollWrites,
  type PayrollMoneyKey,
  type PayslipSummaryRaw,
} from './payroll-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import {
  CompensationExpenseService,
} from '../expenses/compensation-expense.service';
import { SetSalaryStructureDto } from './dto/set-salary-structure.dto';
import { toDhakaDateOnly } from '../common/utils/dhaka-time';
import { PayslipStatus } from '../database/shared-types';
import { loadProfileDisplays } from '../common/identity/profile-display';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

@Injectable()
export class PayrollService {
  private readonly drizzleReads?: PayrollDrizzleRepository;
  private readonly db: LaneDPinnedClient;
  constructor(
    private prisma: PrismaService,
    private readonly compensation: CompensationExpenseService,
    // Drizzle read path (packet11-E, 'payroll.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.db = laneDPinned(database, prisma);
    this.drizzleReads = database
      ? new PayrollDrizzleRepository(database)
      : undefined;
  }
  private drizzleRead() {
    return selectPayrollReads(this.flags, this.drizzleReads);
  }
  // packet20f 'payroll.writes' (flag OFF; registry/env lines are
  // the coordinator's): ONLY setStatus 'reviewed' (status-only).
  // approved/cancelled post/reverse compensation expense
  // (exactly-once money) and stay Prisma even with the flag on.
  private drizzleWrite() {
    return selectPayrollWrites(this.flags, this.drizzleReads);
  }
  // packet22-C granular money keys (flag OFF; registry/env are the
  // coordinator's). Never extend 'payroll.writes' with money legs.
  private drizzleMoney(key: PayrollMoneyKey) {
    return selectPayrollMoney(this.flags, this.drizzleReads, key);
  }

  /**
   * Salary cost excludes commission lines: commissions post their own expense
   * at accrual (v1 + v2), so including them here would double-count.
   */
  private salaryExpenseAmount(payslip: {
    totalEarnings: unknown;
    items?: { type: string; label: string; amount: unknown }[];
  }): number {
    const commission = (payslip.items ?? [])
      .filter((i) => i.type === 'earnings' && i.label === 'Commission')
      .reduce((sum, i) => sum + (Number(i.amount) || 0), 0);
    const net = (Number(payslip.totalEarnings) || 0) - commission;
    return Math.round(net * 100) / 100;
  }

  private salaryExpenseDescription(payslip: {
    periodKey?: string | null;
    id: string;
  }): string {
    return `Salary — ${payslip.periodKey ?? payslip.id}`;
  }

  // Decision #2 (§5.1): periodKey is the per-employee payroll-period identity
  // (YYYY-MM) used for the unique constraint + duplicate detection.
  private computePeriodKey(periodStart: Date): string {
    const y = periodStart.getUTCFullYear();
    const mm = String(periodStart.getUTCMonth() + 1).padStart(2, '0');
    return `${y}-${mm}`;
  }

  async setSalaryStructure(dto: SetSalaryStructureDto, actorId?: string) {
    const dm = this.drizzleMoney('payroll.salary-structure');
    {
      return dm.repository.setSalaryStructureMoney(dm.tenantId, dto, actorId);
    }
  }

  async getSalaryStructure(employeeId: string) {
    const d = this.drizzleRead();
    // Packet51-G shadow (OFF): payslip/structure/payment reads
    // only; generate/approve/status/salary money writes never
    // dual-execute. Identity assembly stays live-only.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    
    const structure = (await d.repository.activeStructure(d.tenantId, employeeId));
    if (!structure)
      throw new NotFoundException(
        `No active salary structure for employee ${employeeId}`,
      );
    return structure;
  }

  async generatePayslip(
    employeeId: string,
    rawPeriodStart: Date,
    rawPeriodEnd: Date,
  ) {
    // Part 2: reduce the period to date-level bounds so it is compared with the
    // structure's day-level effectiveFrom. A client that sent a mid-day (or
    // Dhaka-midnight) instant used to shift the period by up to a day and, with
    // the old `effectiveFrom <= periodStart` test, exclude a structure that
    // started on the period's own first day.
    const periodStart = toDhakaDateOnly(rawPeriodStart);
    const periodEnd = toDhakaDateOnly(rawPeriodEnd);
    if (
      Number.isNaN(periodStart.getTime()) ||
      Number.isNaN(periodEnd.getTime())
    )
      throw new BadRequestException('A payslip period is required');

    const dm = this.drizzleMoney('payroll.generate-pay');
    {
      return dm.repository.generatePayslipMoney(
        dm.tenantId,
        employeeId,
        periodStart,
        periodEnd,
        this.computePeriodKey(periodStart),
      );
    }
  }

  async findAllPayslips(
    page = 1,
    perPage = 20,
    periodKey?: string,
    employeeId?: string,
  ) {
    page = Math.max(1, page);
    perPage = Math.max(1, Math.min(100, perPage));
    const where: any = {};
    if (periodKey) where.periodKey = periodKey;
    if (employeeId) where.employeeId = employeeId;
    const d = this.drizzleRead();
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    
    const [data, total, summary] = (await d.repository
          .listPayslips(d.tenantId, page, perPage, periodKey, employeeId)
          .then(
            (r) =>
              [
                r.data,
                r.total,
                this.shapePayslipSummary(r.summaryRaw),
              ] as const,
          ));

    // Names/emails live on UserProfile now — re-attach the
    // `employee.betterAuthUser.{name,email}` shape the admin payslip
    // list reads (tenant BA row deleted).
    const displays = await loadProfileDisplays(
      this.db,
      data
        .map((r: any) => r.employee?.betterAuthUserId)
        .filter(Boolean) as string[],
    );
    const rows = data.map((r: any) => ({
      ...r,
      employee: r.employee
        ? {
            ...r.employee,
            betterAuthUser: {
              name: displays.get(r.employee.betterAuthUserId)?.name ?? '',
              email: displays.get(r.employee.betterAuthUserId)?.email ?? '',
            },
          }
        : r.employee,
    }));

    return {
      data: rows,
      meta: {
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
        summary,
      },
    };
  }

  // Decision #2 / G-23: the list meta carries financial summary for the current
  // filter (periodKey/employee), computed over the FULL filtered set (not the
  // page) so admin totals are filter-accurate. All plain aggregates — cheap.
  

  /** Shared summary shaping (exact-string sums in, legacy rounding out). */
  private shapePayslipSummary(raw: PayslipSummaryRaw) {
    const totalEarnings =
      Math.round(Number(raw.totalEarnings ?? 0) * 100) / 100;
    const totalDeductions =
      Math.round(Number(raw.totalDeductions ?? 0) * 100) / 100;
    const netPay = Math.round(Number(raw.netPay ?? 0) * 100) / 100;
    const totalCommission =
      Math.round(Number(raw.totalCommission ?? 0) * 100) / 100;
    const totalPaid = Math.round(Number(raw.totalPaid ?? 0) * 100) / 100;
    const outstanding = Math.round((netPay - totalPaid) * 100) / 100;

    return {
      employeeCount: raw.employeeCount,
      totalEarnings,
      totalDeductions,
      totalCommission,
      netPay,
      totalPaid,
      outstanding,
    };
  }

  async findPayslip(id: string) {
    const d = this.drizzleRead();
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    
    const payslip = (await d.repository.findPayslip(d.tenantId, id));
    if (!payslip)
      throw new NotFoundException(`Payslip with ID ${id} not found`);
    return payslip;
  }

  async approvePayslip(id: string) {
    const dm = this.drizzleMoney('payroll.finalize');
    return dm.repository.approvePayslipMoney(dm.tenantId, id);
  }

  // Decision #2 (§5.1): explicit lifecycle transition endpoint.
  // approved payslips are LOCKED — no further status edits (payments still
  // flow through the hr-payments module). Invalid transitions → 400.
  private static readonly STATUS_TRANSITIONS: Record<string, PayslipStatus[]> =
    {
      reviewed: ['draft'],
      approved: ['reviewed'],
      cancelled: ['draft', 'reviewed'],
    };

  async setStatus(
    id: string,
    status: 'reviewed' | 'approved' | 'cancelled',
    actorId?: string,
  ) {
    if (status === 'reviewed') {
      const d = this.drizzleWrite();
      {
        return d.repository.markPayslipReviewed(
          d.tenantId,
          id,
          actorId,
          new Date(),
        );
      }
    }
    if (status === 'approved' || status === 'cancelled') {
      const dm = this.drizzleMoney('payroll.finalize');
      {
        return dm.repository.setStatusMoney(dm.tenantId, id, status, actorId);
      }
    }
    const payslip = await this.db.payslip.findFirst({ where: { id } });
    if (!payslip)
      throw new NotFoundException(`Payslip with ID ${id} not found`);

    const allowed = PayrollService.STATUS_TRANSITIONS[status];
    if (!allowed)
      throw new BadRequestException(`Invalid transition to "${status}"`);
    if (!allowed.includes(payslip.status))
      throw new BadRequestException(
        `Invalid transition from "${payslip.status}" to "${status}"`,
      );

    const data: {
      status: PayslipStatus;
      reviewedAt?: Date;
      approvedAt?: Date;
      reviewedById?: string | null;
      approvedById?: string | null;
    } = { status };
    const now = new Date();
    if (status === 'reviewed') {
      data.reviewedAt = now;
      data.reviewedById = actorId ?? null;
    }
    if (status === 'approved') {
      data.approvedAt = now;
      data.approvedById = actorId ?? null;
    }

    return this.db.$transaction(async (tx) => {
      const updated = await tx.payslip.update({
        where: { id },
        data,
        include: { items: true, employee: true },
      });

      if (status === 'approved') {
        // Approving a payroll run finalises its salary cost (idempotent by
        // payslip id). Commission lines are excluded — they already posted
        // their own expense at accrual.
        const amount = this.salaryExpenseAmount(updated);
        if (amount > 0) {
          await this.compensation.postCompensationExpense(
            {
              sourceType: 'payroll',
              sourceId: payslip.id,
              amount,
              expenseDate: now,
              description: this.salaryExpenseDescription({
                id: payslip.id,
                periodKey: updated.periodKey,
              }),
              categorySlug: 'salaries',
            },
            tx,
          );
        }
      }

      if (status === 'cancelled') {
        // Defensive: current transitions forbid cancelling a finalised
        // payslip, but if a salary expense was posted it must be reversed
        // rather than silently surviving the cancellation.
        await this.compensation.reverseCompensationExpense(
          {
            sourceType: 'payroll',
            sourceId: payslip.id,
            expenseDate: now,
            description: `Salary reversal — ${payslip.periodKey ?? payslip.id}`,
            categorySlug: 'salaries',
          },
          tx,
        );
      }

      return updated;
    });
  }

  async getPayments(payslipId: string) {
    const d = this.drizzleRead();
    return d.repository.getPayments(d.tenantId, payslipId);
  }

  async getSalaryStructureHistory(employeeId: string) {
    const d = this.drizzleRead();
    {
      const history = await d.repository.structureHistory(
        d.tenantId,
        employeeId,
      );
      if (!history)
        throw new NotFoundException(`Employee with ID ${employeeId} not found`);
      return history;
    }
  }

  async getSummary(employeeId: string) {
    const d = this.drizzleRead();
    {
      const bundle = await d.repository.employeeSummary(d.tenantId, employeeId);
      if (!bundle)
        throw new NotFoundException(`Employee with ID ${employeeId} not found`);
      const totalPaid = Number(bundle.paidAmount ?? 0);
      const outstanding =
        Math.round(
          bundle.settledPayslips.reduce((sum, p) => {
            const paid = p.payments.reduce(
              (s, pay) => s + Number(pay.amount),
              0,
            );
            return sum + (Number(p.netPay) - paid);
          }, 0) * 100,
        ) / 100;
      return {
        currentStructure: bundle.currentStructure,
        mirrorSalary:
          bundle.employee.salary != null
            ? Number(bundle.employee.salary)
            : null,
        structures: bundle.structures,
        payslips: bundle.recentPayslips,
        totalPaid: Math.round(totalPaid * 100) / 100,
        outstanding,
      };
    }
  }
}
