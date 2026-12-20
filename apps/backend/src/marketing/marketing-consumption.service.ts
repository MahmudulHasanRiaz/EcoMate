import {
  Inject,
  Injectable,
  Logger,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  MarketingDrizzleRepository,
  marketingDrizzleRead,
} from './marketing-drizzle.repository';
import {
  MarketingPinnedDrizzleRepository,
  marketingPinned,
} from './marketing-pinned-drizzle.repository';
import { AccountingService } from '../accounting/accounting.service';
import { AccountType } from '../database/shared-types';
import {
  MARKETING_EXPENSE_ACCOUNT_CODE,
  MARKETING_EXPENSE_ACCOUNT_NAME,
  MARKETING_PREPAID_ACCOUNT_CODE,
  MARKETING_PREPAID_ACCOUNT_NAME,
  MARKETING_PAYABLE_ACCOUNT_CODE,
  MARKETING_PAYABLE_ACCOUNT_NAME,
} from './marketing.constants';

@Injectable()
export class MarketingConsumptionService {
  private readonly logger = new Logger(MarketingConsumptionService.name);

  constructor(
    private prisma: PrismaService,
    private accounting: AccountingService,
    @Optional() private readonly cache?: CacheService,
    // Drizzle read path (packet15, 'marketing.reads'): only the
    // pure-read totalConsumed aggregate. consume/consumedForDay
    // are money write closures and stay Prisma. @Optional,
    // appended last; flag-off boot unchanged (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new MarketingDrizzleRepository(database)
      : undefined;
    this.pinnedRepo = database
      ? new MarketingPinnedDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleReads?: MarketingDrizzleRepository;
  private readonly pinnedRepo?: MarketingPinnedDrizzleRepository;

  private pinned() {
    return marketingPinned(this.pinnedRepo);
  }

  /** Dual-path selection; see marketing-drizzle.repository.ts. */
  private drizzleRead() {
    return marketingDrizzleRead(this.flags, this.drizzleReads);
  }

  /**
   * Business analytics freshness (P2 §6): consumptions feed the P&L
   * Marketing Cost line (spend-date basis), so every successful consume drops
   * `analytics:*`. No-op without cache; resilient.
   */
  private async invalidateAnalytics(): Promise<void> {
    try {
      await this.cache?.invalidateByPrefix('analytics:');
    } catch {
      /* cache failure must not fail consumption */
    }
  }

  /**
   * FIFO consumption: spend is drawn from the oldest confirmed funding rows
   * first. Each consumption records the effectiveRate captured at draw time so
   * later rate changes never rewrite historical cost (deterministic).
   *
   * @returns rows consumed + shortfall (spend that could not be funded)
   */
  async consume(
    campaignId: string,
    amount: number,
    source = 'spend_sync',
    spendDate?: Date,
  ): Promise<{ consumedRows: number; shortfall: number }> {
    if (amount <= 0) return { consumedRows: 0, shortfall: 0 };

    const pinned = this.pinned();
    const campaign = await pinned.repository.one(
      pinned.tenantId,
      'MarketingCampaign',
      [['id', 'eq', campaignId]],
    );
    if (!campaign) throw new BadRequestException('Campaign not found');

    const ledgerRows = await pinned.repository.many(
      pinned.tenantId,
      'MarketingFundingLedger',
      [
        ['adAccountId', 'eq', campaign.adAccountId],
        ['status', 'in', ['confirmed', 'partially_consumed']],
        ['remainingAmount', 'gt', 0],
      ],
      {
        // Enum declaration order, exactly as the Prisma leg
        // ordered it (fundingType asc, then FIFO by createdAt).
        orderBy: [
          ['fundingType', 'asc'],
          ['createdAt', 'asc'],
          ['id', 'asc'],
        ],
      },
    );

    let remaining = amount;
    let consumedRows = 0;
    let lastPaidRate = 0;

    for (const row of ledgerRows) {
      if (remaining <= 0) break;
      const take =
        Number(row.remainingAmount) >= remaining
          ? remaining
          : Number(row.remainingAmount);
      if (take <= 0) continue;

      try {
        await pinned.repository.write(pinned.tenantId, async (tx) => {
          const current = await tx.one(
            'MarketingFundingLedger',
            [['id', 'eq', row.id]],
            { forUpdate: true },
          );
          if (!current || Number(current.remainingAmount) < take - 1e-9) {
            throw new Error('stale_ledger');
          }
          const calculatedCost =
            Math.round(take * Number(row.effectiveRate) * 100) / 100;
          await tx.create('MarketingConsumption', {
            ledgerId: row.id,
            campaignId,
            consumedAmount: take,
            effectiveRate: Number(row.effectiveRate),
            calculatedCost,
            spendDate: spendDate ?? null,
            source,
          });
          await tx.update('MarketingFundingLedger', row.id, {
            remainingAmount: Number(current.remainingAmount) - take,
            consumedAmount: Number(current.consumedAmount) + take,
            status:
              Number(current.remainingAmount) - take < 1e-9
                ? 'fully_consumed'
                : 'partially_consumed',
          });

          // Accrual journal: Dr Marketing Expense / Cr Marketing Prepaid
          // ONLY for paid credit — promotional credit has no cash outflow
          if (calculatedCost > 0 && row.fundingType !== 'promotional') {
            lastPaidRate = Number(row.effectiveRate);
            await this.createConsumptionJournal(
              calculatedCost,
              spendDate ?? new Date(),
              campaignId,
            );
          }
        });
      } catch (err) {
        if (err instanceof Error && err.message === 'stale_ledger') {
          continue;
        }
        throw err;
      }

      remaining = Math.max(0, Math.round((remaining - take) * 10000) / 10000);
      consumedRows++;
    }

    const shortfall = Math.round(remaining * 10000) / 10000;

    // Threshold shortfall: Dr Marketing Expense / Cr Marketing Payable
    // This represents platform spend not covered by any prepaid funding.
    // Uses the last consumed paid rate as the threshold FX proxy.
    // Skip if no paid rate available — BDT amount will be set at payment reconciliation.
    if (shortfall > 0.0001 && lastPaidRate > 0) {
      const thresholdCost = Math.round(shortfall * lastPaidRate * 100) / 100;
      await this.createThresholdJournal(
        thresholdCost,
        spendDate ?? new Date(),
        campaignId,
      );
    }

    await this.invalidateAnalytics();
    return { consumedRows, shortfall };
  }

  /**
   * Consume spend for every (campaign, date) with spend > 0 after an insights
   * sync.
   *
   * Idempotent per (campaign, insight day): a repeated sync covering the same
   * date only draws the DELTA that has not been consumed yet, so the prepaid
   * balance is never double-drawn and no duplicate journal entry is posted.
   * Shortfall (unfunded spend) is logged, never fails the sync.
   */
  async consumeInsightSpend(
    entries: Array<{ campaignId: string; spend: number; date: Date }>,
  ) {
    for (const entry of entries) {
      try {
        const alreadyConsumed = await this.consumedForDay(
          entry.campaignId,
          entry.date,
        );
        const delta =
          Math.round((Number(entry.spend) - alreadyConsumed) * 10000) / 10000;
        if (delta <= 0.0001) continue;

        const { shortfall } = await this.consume(
          entry.campaignId,
          delta,
          'spend_sync',
          entry.date,
        );
        if (shortfall > 0.0001) {
          this.logger.warn(
            `Unfunded marketing spend: campaign ${entry.campaignId} BDT/CUR ${shortfall} on ${entry.date.toISOString().slice(0, 10)}`,
          );
        }
      } catch (err) {
        this.logger.warn(
          `Consumption failed for campaign ${entry.campaignId}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  /**
   * Spend already drawn for this campaign on the given insight day
   * (UTC-midnight bucketed, matching how the sync parses provider dates).
   */
  private async consumedForDay(campaignId: string, day: Date): Promise<number> {
    const start = new Date(
      Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()),
    );
    const end = new Date(start.getTime() + 86_400_000);
    const pinned = this.pinned();
    const total = await pinned.repository.aggregateSum(
      pinned.tenantId,
      'MarketingConsumption',
      'consumedAmount',
      [
        ['campaignId', 'eq', campaignId],
        ['source', 'eq', 'spend_sync'],
        ['spendDate', 'gte', start],
        ['spendDate', 'lt', end],
      ],
    );
    return Number(total ?? 0);
  }

  async totalConsumed(adAccountId?: string) {
    const drizzle = this.drizzleRead();
    {
      return drizzle.repository.consumptionTotals(
        drizzle.tenantId,
        adAccountId,
      );
    }
  }

  /**
   * Threshold journal: Dr Marketing Expense / Cr Marketing Payable.
   * Created when spend exceeds available prepaid funding (shortfall = billed amount).
   */
  private async createThresholdJournal(
    amount: number,
    spendDate: Date,
    campaignId: string,
  ) {
    const pinned = this.pinned();
    const period = await pinned.repository.one(
      pinned.tenantId,
      'FinancialPeriod',
      [
        ['startDate', 'lte', spendDate],
        ['endDate', 'gte', spendDate],
      ],
      { orderBy: [['startDate', 'desc']] },
    );
    if (!period || period.isClosed) {
      this.logger.warn(
        `No open period for threshold journal on ${spendDate.toISOString().slice(0, 10)} — skipping`,
      );
      return;
    }

    const expenseAccount = await this.ensureAccount(
      MARKETING_EXPENSE_ACCOUNT_CODE,
      MARKETING_EXPENSE_ACCOUNT_NAME,
      'expense',
    );
    const payableAccount = await this.ensureAccount(
      MARKETING_PAYABLE_ACCOUNT_CODE,
      MARKETING_PAYABLE_ACCOUNT_NAME,
      'liability',
    );

    await this.accounting.createEntry(
      {
        periodId: period.id,
        entryDate: spendDate.toISOString(),
        description: `Marketing threshold (unfunded) — campaign ${campaignId}`,
        referenceNo: `MTH-${campaignId.slice(0, 8)}-${spendDate.toISOString().slice(0, 10)}`,
        lines: [
          {
            accountId: expenseAccount.id,
            debit: amount,
            credit: 0,
            description: 'Marketing expense from unfunded spend',
          },
          {
            accountId: payableAccount.id,
            debit: 0,
            credit: amount,
            description: 'Threshold payable to platform',
          },
        ],
      },
      undefined,
    );
  }

  /**
   * Accrual journal entry: Dr Marketing Expense / Cr Marketing Prepaid.
   * Created at spend/consumption time, NOT at deposit time.
   */
  private async createConsumptionJournal(
    amount: number,
    spendDate: Date,
    campaignId: string,
  ) {
    const pinned = this.pinned();
    const period = await pinned.repository.one(
      pinned.tenantId,
      'FinancialPeriod',
      [
        ['startDate', 'lte', spendDate],
        ['endDate', 'gte', spendDate],
      ],
      { orderBy: [['startDate', 'desc']] },
    );
    if (!period || period.isClosed) {
      this.logger.warn(
        `No open period for consumption journal on ${spendDate.toISOString().slice(0, 10)} — skipping`,
      );
      return;
    }

    const expenseAccount = await this.ensureAccount(
      MARKETING_EXPENSE_ACCOUNT_CODE,
      MARKETING_EXPENSE_ACCOUNT_NAME,
      'expense',
    );
    const prepaidAccount = await this.ensureAccount(
      MARKETING_PREPAID_ACCOUNT_CODE,
      MARKETING_PREPAID_ACCOUNT_NAME,
      'asset',
    );

    await this.accounting.createEntry(
      {
        periodId: period.id,
        entryDate: spendDate.toISOString(),
        description: `Marketing consumption — campaign ${campaignId}`,
        referenceNo: `MCON-${campaignId.slice(0, 8)}-${spendDate.toISOString().slice(0, 10)}`,
        lines: [
          {
            accountId: expenseAccount.id,
            debit: amount,
            credit: 0,
            description: 'Marketing expense recognized at spend time',
          },
          {
            accountId: prepaidAccount.id,
            debit: 0,
            credit: amount,
            description: 'Marketing prepaid credit consumed',
          },
        ],
      },
      undefined,
    );
  }

  private async ensureAccount(code: string, name: string, type: AccountType) {
    const pinned = this.pinned();
    const existing = await pinned.repository.one(pinned.tenantId, 'Account', [
      ['code', 'eq', code],
    ]);
    if (existing) return existing;
    return pinned.repository.create(pinned.tenantId, 'Account', {
      code,
      name,
      type,
      isGroup: false,
    });
  }
}
