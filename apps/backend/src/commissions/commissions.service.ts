import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { Inject, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  CommissionsDrizzleRepository,
  commissionsDrizzleDeleteRule,
  commissionsDrizzleRead,
  commissionsDrizzleWrite,
} from './commissions-drizzle.repository';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';

import { commissionsEngineDrizzle } from './commission-engine-drizzle.repository';

import { CompensationExpenseService } from '../expenses/compensation-expense.service';
import { CreateCommissionRuleDto } from './dto/create-commission-rule.dto';
import { UpdateCommissionRuleDto } from './dto/update-commission-rule.dto';
import { ReverseEarningDto } from './dto/reverse-earning.dto';

@Injectable()
export class CommissionsService {
  private readonly logger = new Logger(CommissionsService.name);
  private confirmedStatusIdCache: string | null | undefined;

  constructor(
    private prisma: PrismaService,
    private readonly compensation: CompensationExpenseService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    // Packet66-G shadow (OFF): delete-rule id-gate dual-read.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleRepo = database
      ? new CommissionsDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleRepo?: CommissionsDrizzleRepository;

  // Resolve the default 'Confirmed' OrderStatus id at runtime. The Commission
  // model has no statusKey field, so match by name (case-insensitive) per the
  // plan. Cached across the service lifetime (status table is static).
  

  async createRule(dto: CreateCommissionRuleDto, actorId?: string) {
    // packet20f 'commissions.writes' (flag OFF): legacy rule
    // config only; deleteRule/reversals/earnings stay Prisma.
    const drizzle = commissionsDrizzleWrite(this.database, this.flags);
    {
      return drizzle.repository.createLegacyRule(
        drizzle.tenantId,
        dto,
        actorId,
      );
    }
  }

  async updateRule(id: string, dto: UpdateCommissionRuleDto) {
    const drizzle = commissionsDrizzleWrite(this.database, this.flags);
    {
      return drizzle.repository.updateLegacyRule(drizzle.tenantId, id, dto);
    }
  }

  async setActive(id: string, isActive: boolean) {
    const drizzle = commissionsDrizzleWrite(this.database, this.flags);
    {
      return drizzle.repository.setLegacyRuleActive(
        drizzle.tenantId,
        id,
        isActive,
      );
    }
  }

  async deleteRule(id: string) {
    // Packet28 'commissions.delete-rule' (flag OFF).
    const drizzle = commissionsDrizzleDeleteRule(this.database, this.flags);
    {
      return drizzle.repository.deleteLegacyRule(drizzle.tenantId, id);
    }
  }

  async listRules(filter: { employeeId?: string; isActive?: boolean } = {}) {
    const drizzle = commissionsDrizzleRead(this.database, this.flags);
    {
      return drizzle.repository.listLegacyRules(drizzle.tenantId, filter);
    }
  }

  async listEarnings(
    filter: {
      employeeId?: string;
      reversed?: string;
      inPayroll?: string;
    } = {},
    page = 1,
    perPage = 20,
  ) {
    page = Math.max(1, page);
    perPage = Math.max(1, Math.min(100, perPage));
    const drizzle = commissionsDrizzleRead(this.database, this.flags);
    let data: any[];
    let total: number;
    let totals: { _sum: { amount: unknown } };
    let reversalTotals: { _sum: { amount: unknown } };
    {
      const raw = await drizzle.repository.listEarningsRaw(
        drizzle.tenantId,
        filter,
        page,
        perPage,
      );
      data = raw.data;
      total = raw.total;
      totals = { _sum: { amount: raw.totalAmount } };
      reversalTotals = { _sum: { amount: raw.reversalAmount } };
    }
    const totalCommission =
      Math.round(Number(totals._sum.amount ?? 0) * 100) / 100;
    const totalReversed =
      Math.round(Number(reversalTotals._sum.amount ?? 0) * 100) / 100;
    return {
      data,
      meta: {
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
        totals: {
          totalCommission,
          totalReversed,
          netPayable: Math.round((totalCommission - totalReversed) * 100) / 100,
        },
      },
    };
  }

  // Decision #1 (§D1): the original earning is immutable — a reversal is ALWAYS
  // recorded as a CommissionReversal row (it reduces future payable; if the
  // earning is inside an approved payslip the payslip snapshot is untouched).
  // Idempotent per (earningId, orderId) — re-calling with the same order context
  // returns the existing reversal instead of duplicating; a manual reversal
  // (orderId null) with a prior manual reversal is a friendly 409.
  async reverseEarning(
    earningId: string,
    dto: ReverseEarningDto,
    actorId?: string,
  ) {
    if (!dto.reason?.trim()) {
      throw new BadRequestException('reason is required');
    }
    // packet22-D 'commissions.engine' (flag OFF).
    const drizzle = commissionsEngineDrizzle(this.database, this.flags);
    {
      const { reversal, warnings } = await drizzle.repository.reverseEarning(
        drizzle.tenantId,
        earningId,
        dto,
        actorId,
      );
      for (const warning of warnings) this.logger.error(warning);
      return reversal;
    }
  }

  // ORDER-HOOK entry: reverse every approved earning tied to an order when the
  // order is cancelled / refunded / returned. Purely additive + resilient —
  // nothing here can break the order flow (callers also wrap this in try/catch).
  async reverseForOrder(
    orderId: string,
    refundAmount?: number,
    reason = 'Order reversed',
  ): Promise<{ reversed: number; already: number }> {
    let earnings: { id: string }[] = [];
    const drizzle = commissionsEngineDrizzle(this.database, this.flags);
    try {
      earnings = ((
            await drizzle.repository.approvedEarningIds(
              drizzle.tenantId,
              orderId,
            )
          ).map((id) => ({ id })));
    } catch (err) {
      this.logger.warn(
        `Commission reversal lookup failed for order ${orderId}:`,
        err,
      );
      return { reversed: 0, already: 0 };
    }

    let reversed = 0;
    let already = 0;
    for (const earning of earnings) {
      try {
        await this.reverseEarning(
          earning.id,
          {
            orderId,
            reason,
            ...(refundAmount != null ? { refundedAmount: refundAmount } : {}),
          },
          undefined,
        );
        reversed += 1;
      } catch (err) {
        // Already-reversed (idempotent) → count as already; anything else is
        // logged and skipped so the order flow is never blocked.
        already += 1;
        this.logger.warn(
          `Commission reversal skipped for earning ${earning.id} on order ${orderId}:`,
          err,
        );
      }
    }
    return { reversed, already };
  }

  // Idempotent: re-running for the same order only ever creates one earning per
  // rule because of the unique (orderId, ruleId) constraint + skipDuplicates.
  // Errors are swallowed (logged) so order hooks never break the order flow.
  async processOrderCommissions(orderId: string): Promise<number> {
    // packet22-D 'commissions.engine' (flag OFF). Selector outside
    // the swallow-all try: enabled-but-unwired must throw, not 0.
    const drizzle = commissionsEngineDrizzle(this.database, this.flags);
    try {
      {
        const { count, warnings } =
          await drizzle.repository.processOrderCommissions(
            drizzle.tenantId,
            orderId,
          );
        for (const warning of warnings) this.logger.error(warning);
        return count;
      }
    } catch (err) {
      this.logger.error(
        `Commission processing failed for order ${orderId}:`,
        err,
      );
      return 0;
    }
  }
}
