import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AccountingService } from '../accounting/accounting.service';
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
import { CreateFundingDto, PostFundingDto } from './dto/marketing.dto';
import {
  MARKETING_PREPAID_ACCOUNT_CODE,
  MARKETING_PREPAID_ACCOUNT_NAME,
} from './marketing.constants';
import { getTenantContext } from '../tenancy/tenant-context';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';

@Injectable()
export class MarketingFundingService {
  private readonly logger = new Logger(MarketingFundingService.name);

  constructor(
    private prisma: PrismaService,
    private accounting: AccountingService,
    // Drizzle read path (packet10, 'marketing.reads'). @Optional,
    // appended after the existing params, so existing tests and any
    // boot without those modules keep working on the Prisma path
    // (fail-to-Prisma). MarketingModule imports both; construction
    // never connects (lazy pool), so flag-off boot is unchanged.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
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

  async addFunding(dto: CreateFundingDto, userId?: string) {
    const pinned = this.pinned();
    const adAccount = await pinned.repository.adAccountWithConnection(
      pinned.tenantId,
      dto.adAccountId,
    );
    if (!adAccount) throw new NotFoundException('Ad account not found');

    const currencyAmount = Math.round(dto.currencyAmount * 100) / 100;
    const eventuallyBaseAmount = dto.baseAmount;
    const computedBaseAmount =
      eventuallyBaseAmount ??
      Math.round(currencyAmount * (dto.effectiveRate ?? 0) * 100) / 100;
    const effectiveRate =
      dto.effectiveRate ??
      (computedBaseAmount > 0 ? computedBaseAmount / currencyAmount : 1);

    if (computedBaseAmount <= 0) {
      throw new BadRequestException(
        'baseAmount is required when currency is not the base currency',
      );
    }

    return pinned.repository.write(pinned.tenantId, async (tx) => {
      const entry = await tx.create('MarketingFundingEntry', {
        platform: adAccount.connection.platform.slug,
        adAccountId: adAccount.id,
        fundingType: (dto.fundingType as any) ?? 'paid',
        fundingSource: dto.fundingSource,
        fundingDate: new Date(dto.fundingDate),
        currency: dto.currency ?? adAccount.currency,
        currencyAmount,
        baseCurrency: dto.baseCurrency ?? 'BDT',
        baseAmount: computedBaseAmount,
        effectiveRate,
        reference: dto.reference,
        remarks: dto.remarks,
        status: 'draft',
        createdBy: userId ?? null,
      });

      await tx.create('MarketingFundingLedger', {
        fundingEntryId: entry.id,
        adAccountId: adAccount.id,
        fundingType: (dto.fundingType as any) ?? 'paid',
        receivedAmount: currencyAmount,
        remainingAmount: currencyAmount,
        effectiveRate,
        consumedAmount: 0,
        status: 'confirmed',
      });

      return entry;
    });
  }

  async list(page = 1, perPage = 20, adAccountId?: string) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const where: any = {};
    if (adAccountId) where.adAccountId = adAccountId;
    const drizzle = this.drizzleRead();
    const { data, total } = await drizzle.repository.fundingEntriesPage(
      drizzle.tenantId,
      page,
      perPage,
      adAccountId,
    );
    return {
      data,
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
    };
  }

  async summary() {
    const drizzle = this.drizzleRead();
    // Packet54-G shadow (OFF): funding summary dual-read compare,
    // accounts projected to id/name; funding post/allocation/send/
    // OAuth secrets never shadowed/dual-executed.

    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const { rows, accounts } = await drizzle.repository.fundingSummary(
      drizzle.tenantId,
    );
    const accountById = new Map(accounts.map((a) => [a.id, a]));
    return rows.map((r) => ({
      adAccountId: r.adAccountId,
      adAccountName: accountById.get(r.adAccountId)?.name ?? null,
      remainingAmount: Number(r._sum.remainingAmount ?? 0),
      receivedAmount: Number(r._sum.receivedAmount ?? 0),
      consumedAmount: Number(r._sum.consumedAmount ?? 0),
    }));
  }

  async confirm(id: string, userId?: string) {
    const pinned = this.pinned();
    const entry = await pinned.repository.one(
      pinned.tenantId,
      'MarketingFundingEntry',
      [['id', 'eq', id]],
    );
    if (!entry) throw new NotFoundException('Funding entry not found');
    if (entry.status !== 'draft') {
      throw new ConflictException(
        `Cannot confirm entry in status "${entry.status}"`,
      );
    }
    const updated = await pinned.repository.update(
      pinned.tenantId,
      'MarketingFundingEntry',
      id,
      { status: 'confirmed' },
    );
    await this.audit('funding.confirm', id, userId);
    return updated;
  }

  /**
   * Post the confirmed funding to accounting: Dr Marketing Expenses /
   * Cr funding account, on the first open financial period containing the
   * funding date. Rejects closed periods (accounting rule) and preserves
   * double-entry totals.
   */
  async post(id: string, dto: PostFundingDto, userId?: string) {
    const pinned = this.pinned();
    const entry = await pinned.repository.fundingEntryWithAdAccount(
      pinned.tenantId,
      id,
    );
    if (!entry) throw new NotFoundException('Funding entry not found');
    if (entry.status !== 'confirmed') {
      throw new ConflictException(
        `Cannot post entry in status "${entry.status}" (confirm it first)`,
      );
    }
    if (entry.journalEntryId) {
      throw new ConflictException('Entry is already posted to accounting');
    }

    const period = await pinned.repository.one(
      pinned.tenantId,
      'FinancialPeriod',
      [
        ['startDate', 'lte', entry.fundingDate],
        ['endDate', 'gte', entry.fundingDate],
      ],
      { orderBy: [['startDate', 'desc']] },
    );
    if (!period) {
      throw new BadRequestException(
        'No open-or-past financial period covers the funding date',
      );
    }
    if (period.isClosed) {
      throw new BadRequestException(
        'Financial period is closed — funding cannot be posted',
      );
    }

    const isPromotional = entry.fundingType === 'promotional';

    // Promotional credit: no cash outflow → no journal entry
    let journalEntry: any = null;
    if (!isPromotional) {
      const marketingPrepaid = await this.ensureMarketingPrepaidAccount();
      const fundingAccount = await pinned.repository.one(
        pinned.tenantId,
        'Account',
        [['id', 'eq', dto.fundingAccountId]],
      );
      if (!fundingAccount)
        throw new NotFoundException('Funding account not found');
      if (fundingAccount.isGroup) {
        throw new BadRequestException(
          `Account "${fundingAccount.name}" is a group account and cannot be posted to`,
        );
      }

      journalEntry = await this.accounting.createEntry(
        {
          periodId: period.id,
          entryDate: entry.fundingDate.toISOString(),
          description: `Marketing funding — ${entry.adAccount.name}${entry.reference ? ` (${entry.reference})` : ''}`,
          referenceNo: `FUND-${entry.id.slice(0, 8)}`,
          lines: [
            {
              accountId: marketingPrepaid.id,
              debit: Number(entry.baseAmount),
              credit: 0,
              description: 'Marketing prepaid credit deposit',
            },
            {
              accountId: fundingAccount.id,
              debit: 0,
              credit: Number(entry.baseAmount),
              description: 'Funding source',
            },
          ],
        },
        userId,
      );
    }

    const updated = await pinned.repository.update(
      pinned.tenantId,
      'MarketingFundingEntry',
      id,
      {
        journalEntryId: journalEntry?.id ?? null,
        status: 'posted',
        postedAt: new Date(),
      },
    );
    await this.audit('funding.post', id, userId, {
      entryNo: journalEntry?.entryNo ?? null,
      fundingType: entry.fundingType,
    });
    return { ...updated, journalEntry };
  }

  async archive(id: string, userId?: string) {
    const pinned = this.pinned();
    const entry = await pinned.repository.fundingEntryWithLedger(
      pinned.tenantId,
      id,
    );
    if (!entry) throw new NotFoundException('Funding entry not found');
    const remaining = entry.ledger.reduce(
      (sum, l) => sum + Number(l.remainingAmount),
      0,
    );
    if (remaining > 0.0001) {
      throw new ConflictException(
        'Entry still has unconsumed funds — archive after it is fully consumed',
      );
    }
    const updated = await pinned.repository.update(
      pinned.tenantId,
      'MarketingFundingEntry',
      id,
      { status: 'archived' },
    );
    await this.audit('funding.archive', id, userId);
    return updated;
  }

  async remove(id: string, userId?: string) {
    const pinned = this.pinned();
    const entry = await pinned.repository.one(
      pinned.tenantId,
      'MarketingFundingEntry',
      [['id', 'eq', id]],
    );
    if (!entry) throw new NotFoundException('Funding entry not found');
    if (entry.status !== 'draft') {
      throw new ConflictException('Only draft funding entries can be deleted');
    }
    await pinned.repository.write(pinned.tenantId, async (tx) => {
      await tx.deleteMany('MarketingFundingLedger', [
        ['fundingEntryId', 'eq', id],
      ]);
      await tx.delete('MarketingFundingEntry', id);
    });
    await this.audit('funding.delete', id, userId);
    return { success: true };
  }

  private async ensureMarketingPrepaidAccount() {
    const pinned = this.pinned();
    const account = await pinned.repository.one(pinned.tenantId, 'Account', [
      ['code', 'eq', MARKETING_PREPAID_ACCOUNT_CODE],
    ]);
    if (account) return account;
    const created = await pinned.repository.create(pinned.tenantId, 'Account', {
      code: MARKETING_PREPAID_ACCOUNT_CODE,
      name: MARKETING_PREPAID_ACCOUNT_NAME,
      type: 'asset',
      isGroup: false,
    });
    this.logger.log(
      `Created marketing prepaid account ${created.code} (${created.id})`,
    );
    return created;
  }

  private async audit(
    action: string,
    entityId: string,
    actorId?: string,
    metadata?: any,
  ) {
    const pinned = this.pinned();
    await pinned.repository.audit(pinned.tenantId, {
      action,
      entityType: 'funding',
      entityId,
      actorId,
      metadata: metadata ?? {},
    });
  }
}
