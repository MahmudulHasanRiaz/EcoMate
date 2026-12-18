import { getTenantContext, tenantCompound } from '../tenancy/tenant-context';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Optional,
  Inject,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  AccountingDrizzleRepository,
  selectAccountingJournalPosting,
  selectAccountingReads,
} from './accounting-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import { CreateJournalEntryDto } from './dto/create-journal-entry.dto';

@Injectable()
export class AccountingService {
  private readonly drizzleReads?: AccountingDrizzleRepository;
  constructor(
    private prisma: PrismaService,
    // Drizzle read path (packet11-E, 'accounting.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new AccountingDrizzleRepository(database)
      : undefined;
  }
  private drizzleRead() {
    return selectAccountingReads(this.flags, this.drizzleReads);
  }
  /** Packet22-B money closure ('accounting.journal-posting', flag-off). */
  private drizzleJournal() {
    return selectAccountingJournalPosting(this.flags, this.drizzleReads);
  }

  async createEntry(dto: CreateJournalEntryDto, userId?: string) {
    const drizzle = this.drizzleJournal();
    if (drizzle) {
      return drizzle.repository.createEntry(drizzle.tenantId, dto, userId);
    }
    if (!dto.lines || dto.lines.length === 0) {
      throw new BadRequestException(
        'Journal entry must have at least one line',
      );
    }

    let totalDebit = 0;
    let totalCredit = 0;

    for (const line of dto.lines) {
      if (line.debit > 0 && line.credit > 0) {
        throw new BadRequestException('Line cannot have both debit and credit');
      }
      if (line.debit === 0 && line.credit === 0) {
        throw new BadRequestException('Line must have either debit or credit');
      }
      totalDebit += line.debit;
      totalCredit += line.credit;
    }

    if (Math.round(totalDebit * 100) !== Math.round(totalCredit * 100)) {
      throw new BadRequestException('Total debit must equal total credit');
    }

    const period = await this.prisma.financialPeriod.findFirst({
      where: { id: dto.periodId },
    });
    if (!period) {
      throw new NotFoundException(
        `Financial period with ID ${dto.periodId} not found`,
      );
    }
    if (period.isClosed) {
      throw new BadRequestException(
        'Cannot post entry to a closed financial period',
      );
    }

    const accountIds = dto.lines.map((l) => l.accountId);
    const accounts = await this.prisma.account.findMany({
      where: { id: { in: accountIds } },
    });
    const foundIds = new Set(accounts.map((a) => a.id));
    for (const accountId of accountIds) {
      if (!foundIds.has(accountId)) {
        throw new NotFoundException(`Account with ID ${accountId} not found`);
      }
    }
    const groupAccount = accounts.find((a) => a.isGroup);
    if (groupAccount) {
      throw new BadRequestException(
        `Account "${groupAccount.name}" (${groupAccount.code}) is a group account and cannot be posted to directly`,
      );
    }

    const date = new Date(dto.entryDate);
    if (date < period.startDate || date > period.endDate) {
      throw new BadRequestException(
        'Entry date must be within the financial period',
      );
    }

    // Entry number keys off the DHAKA calendar day of the user-supplied
    // entryDate (dashboard-counts audit §1c/§6 P1.6): server-local getters
    // keyed 00:00–05:59 Dhaka entries to the previous Dhaka day. The 'JE'
    // family of OrderCounter keeps journal numbers off the order sequence.
    const { year, month, day } = dhakaDateParts(date);
    const dateStr = `${String(year).slice(2)}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;

    return this.prisma.$transaction(async (tx) => {
      const counter = await tx.orderCounter.upsert({
        where: {
          tenantId_date_family: tenantCompound({ date: dateStr, family: 'JE' }),
        },
        update: { seq: { increment: 1 } },
        create: { date: dateStr, family: 'JE', seq: 1 },
      });

      const entryNo = `JE-${counter.date}-${String(counter.seq).padStart(4, '0')}`;

      return tx.journalEntry.create({
        data: {
          entryNo,
          periodId: dto.periodId,
          entryDate: date,
          description: dto.description,
          totalDebit: Math.round(totalDebit * 100) / 100,
          totalCredit: Math.round(totalCredit * 100) / 100,
          referenceNo: dto.referenceNo,
          createdBy: userId,
          lines: {
            create: dto.lines.map((line) => ({
              accountId: line.accountId,
              debit: line.debit,
              credit: line.credit,
              description: line.description,
            })),
          },
        },
        include: {
          lines: { include: { account: true } },
          period: true,
        },
      });
    });
  }

  async findAllEntries(page: number, perPage: number, periodId?: string) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 10));
    const where: any = {};
    if (periodId) where.periodId = periodId;

    const d = this.drizzleRead();
    // Packet51-G shadow (OFF): entry list/detail reads only;
    // journal posting/delete + reports never dual-execute.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = () =>
      Promise.all([
        this.prisma.journalEntry.findMany({
          where,
          include: {
            lines: { include: { account: true } },
            period: true,
          },
          orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }],
          skip: (page - 1) * perPage,
          take: perPage,
        }),
        this.prisma.journalEntry.count({ where }),
      ]);
    const [data, total] = d
      ? await d.repository
          .listEntries(d.tenantId, page, perPage, periodId)
          .then((r) => [r.data, r.total] as const)
      : await (shadowReadOrNull(
          this.shadow,
          'accounting.reads',
          tenantId,
          prismaRead,
          repo && tenantId
            ? () =>
                repo
                  .listEntries(tenantId, page, perPage, periodId)
                  .then((r) => [r.data, r.total] as const)
            : null,
        ) ?? prismaRead());

    return {
      data,
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
    };
  }

  async getEntry(id: string) {
    const d = this.drizzleRead();
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = () =>
      this.prisma.journalEntry.findFirst({
        where: { id },
        include: {
          lines: { include: { account: true } },
          period: true,
        },
      });
    const entry = d
      ? await d.repository.getEntry(d.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'accounting.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.getEntry(tenantId, id) : null,
        ) ?? prismaRead());
    if (!entry)
      throw new NotFoundException(`Journal entry with ID ${id} not found`);
    return entry;
  }

  async deleteEntry(id: string) {
    const drizzle = this.drizzleJournal();
    if (drizzle) {
      return drizzle.repository.deleteEntry(drizzle.tenantId, id);
    }
    const entry = await this.prisma.journalEntry.findFirst({ where: { id } });
    if (!entry)
      throw new NotFoundException(`Journal entry with ID ${id} not found`);

    // Check if linked to an expense
    const linkedExpense = await this.prisma.expense.findFirst({
      where: { journalEntryId: id },
    });
    if (linkedExpense) {
      throw new BadRequestException(
        `Cannot delete journal entry linked to expense "${linkedExpense.description.slice(0, 50)}". Delete the expense first.`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      return tx.journalEntry.delete({ where: { id } });
    });
  }

  async trialBalance(periodId: string) {
    // Raw SQL needed: multi-table LEFT JOIN with conditional aggregation (SUM + CASE inside
    // COALESCE) filtered by periodId. Prisma's query builder cannot express SUM with
    // conditional CASE WHEN across joined relations; this avoids fetching all lines and
    // aggregating in application memory, which would be O(n) per account.
    const d = this.drizzleRead();
    const rows = d
      ? await d.repository.trialBalanceRows(d.tenantId, periodId)
      : await this.prisma.$queryRawUnsafe<any[]>(
          `SELECT a.type, a.id as account_id, a.code as account_code, a.name as account_name,
              COALESCE(SUM(CASE WHEN je.id IS NOT NULL AND je."periodId" = $1 THEN jel.debit ELSE 0 END), 0) as total_debit,
              COALESCE(SUM(CASE WHEN je.id IS NOT NULL AND je."periodId" = $1 THEN jel.credit ELSE 0 END), 0) as total_credit
       FROM "Account" a
       LEFT JOIN "JournalEntryLine" jel ON jel."accountId" = a.id
       LEFT JOIN "JournalEntry" je ON je.id = jel."entryId"
       WHERE a."isActive" = true
       GROUP BY a.id, a.code, a.name, a.type
       ORDER BY a.code`,
          periodId,
        );

    const accounts = rows.map((row: any) => ({
      ...row,
      total_debit: Number(row.total_debit),
      total_credit: Number(row.total_credit),
    }));

    const totalDebit = accounts.reduce(
      (sum: number, a: any) => sum + a.total_debit,
      0,
    );
    const totalCredit = accounts.reduce(
      (sum: number, a: any) => sum + a.total_credit,
      0,
    );

    return { accounts, totalDebit, totalCredit };
  }

  async profitAndLoss(periodId: string) {
    // Raw SQL needed: same multi-table LEFT JOIN pattern as trialBalance, also filtering
    // account types (income/expense only). Prisma cannot express the CASE-wrapped
    // debit-credit difference per line across a polymorphic period filter.
    const d = this.drizzleRead();
    const rows = d
      ? await d.repository.profitAndLossRows(d.tenantId, periodId)
      : await this.prisma.$queryRawUnsafe<any[]>(
          `SELECT a.type, a.id as account_id, a.code as account_code, a.name as account_name,
              COALESCE(SUM(CASE WHEN je.id IS NOT NULL AND je."periodId" = $1 THEN jel.debit - jel.credit ELSE 0 END), 0) as balance
       FROM "Account" a
       LEFT JOIN "JournalEntryLine" jel ON jel."accountId" = a.id
       LEFT JOIN "JournalEntry" je ON je.id = jel."entryId"
       WHERE a.type IN ('income', 'expense') AND a."isActive" = true
       GROUP BY a.id, a.code, a.name, a.type
       ORDER BY a.code`,
          periodId,
        );

    const incomeAccounts: any[] = [];
    const expenseAccounts: any[] = [];
    let totalIncome = 0;
    let totalExpense = 0;

    for (const row of rows) {
      const balance = Number(row.balance);
      const entry = { ...row, balance };
      if (row.type === 'income') {
        incomeAccounts.push(entry);
        totalIncome += Math.abs(balance);
      } else if (row.type === 'expense') {
        expenseAccounts.push(entry);
        totalExpense += Math.abs(balance);
      }
    }

    return {
      incomeAccounts,
      expenseAccounts,
      totalIncome,
      totalExpense,
      netProfit: totalIncome - totalExpense,
    };
  }

  async balanceSheet(periodId: string) {
    // Raw SQL needed: same multi-table LEFT JOIN / conditional aggregation pattern, filtering
    // to balance-sheet account types (asset/liability/equity). Prisma cannot express
    // COALESCE(SUM(CASE ...)) across joined relations in a single query.
    const d = this.drizzleRead();
    const rows = d
      ? await d.repository.balanceSheetRows(d.tenantId, periodId)
      : await this.prisma.$queryRawUnsafe<any[]>(
          `SELECT a.type, a.id as account_id, a.code as account_code, a.name as account_name,
              COALESCE(SUM(CASE WHEN je.id IS NOT NULL AND je."periodId" = $1 THEN jel.debit - jel.credit ELSE 0 END), 0) as balance
       FROM "Account" a
       LEFT JOIN "JournalEntryLine" jel ON jel."accountId" = a.id
       LEFT JOIN "JournalEntry" je ON je.id = jel."entryId"
       WHERE a.type IN ('asset', 'liability', 'equity') AND a."isActive" = true
       GROUP BY a.id, a.code, a.name, a.type
       ORDER BY a.code`,
          periodId,
        );

    const assetAccounts: any[] = [];
    const liabilityAccounts: any[] = [];
    const equityAccounts: any[] = [];
    let totalAssets = 0;
    let totalLiabilities = 0;
    let totalEquity = 0;

    for (const row of rows) {
      const balance = Number(row.balance);
      const absBalance = Math.abs(balance);
      const entry = { ...row, balance };
      if (row.type === 'asset') {
        assetAccounts.push(entry);
        totalAssets += absBalance;
      } else if (row.type === 'liability') {
        liabilityAccounts.push(entry);
        totalLiabilities += absBalance;
      } else if (row.type === 'equity') {
        equityAccounts.push(entry);
        totalEquity += absBalance;
      }
    }

    return {
      assetAccounts,
      liabilityAccounts,
      equityAccounts,
      totalAssets,
      totalLiabilities,
      totalEquity,
    };
  }

  async accountLedger(accountId: string, periodId?: string) {
    const d = this.drizzleRead();
    if (d) {
      const bundle = await d.repository.accountLedger(
        d.tenantId,
        accountId,
        periodId,
      );
      if (!bundle)
        throw new NotFoundException(`Account with ID ${accountId} not found`);
      const entries = bundle.lines.map((line: any) => ({
        ...line,
        debit: Number(line.debit),
        credit: Number(line.credit),
      }));
      const totalDebit = entries.reduce((s: number, e: any) => s + e.debit, 0);
      const totalCredit = entries.reduce(
        (s: number, e: any) => s + e.credit,
        0,
      );
      return { account: bundle.account, entries, totalDebit, totalCredit };
    }
    const account = await this.prisma.account.findFirst({
      where: { id: accountId },
    });
    if (!account)
      throw new NotFoundException(`Account with ID ${accountId} not found`);

    const where: any = { accountId };
    if (periodId) {
      where.entry = { periodId };
    }

    const lines = await this.prisma.journalEntryLine.findMany({
      where,
      include: {
        entry: {
          select: { entryNo: true, entryDate: true, description: true },
        },
      },
      orderBy: { entry: { entryDate: 'asc' } },
    });

    const entries = lines.map((line: any) => ({
      ...line,
      debit: Number(line.debit),
      credit: Number(line.credit),
    }));

    const totalDebit = entries.reduce(
      (sum: number, e: any) => sum + e.debit,
      0,
    );
    const totalCredit = entries.reduce(
      (sum: number, e: any) => sum + e.credit,
      0,
    );

    return { account, entries, totalDebit, totalCredit };
  }
}
