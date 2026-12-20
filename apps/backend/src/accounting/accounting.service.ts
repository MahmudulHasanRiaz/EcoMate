import { getTenantContext } from '../tenancy/tenant-context';
import { Injectable, NotFoundException, Optional, Inject } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import {
  AccountingDrizzleRepository,
  selectAccountingJournalPosting,
  selectAccountingReads,
} from './accounting-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';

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
    {
      return drizzle.repository.createEntry(drizzle.tenantId, dto, userId);
    }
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
    
    const [data, total] = (await d.repository
          .listEntries(d.tenantId, page, perPage, periodId)
          .then((r) => [r.data, r.total] as const));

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
    
    const entry = (await d.repository.getEntry(d.tenantId, id));
    if (!entry)
      throw new NotFoundException(`Journal entry with ID ${id} not found`);
    return entry;
  }

  async deleteEntry(id: string) {
    const drizzle = this.drizzleJournal();
    {
      return drizzle.repository.deleteEntry(drizzle.tenantId, id);
    }
  }

  async trialBalance(periodId: string) {
    // Raw SQL needed: multi-table LEFT JOIN with conditional aggregation (SUM + CASE inside
    // COALESCE) filtered by periodId. Prisma's query builder cannot express SUM with
    // conditional CASE WHEN across joined relations; this avoids fetching all lines and
    // aggregating in application memory, which would be O(n) per account.
    const d = this.drizzleRead();
    const rows = (await d.repository.trialBalanceRows(d.tenantId, periodId));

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
    const rows = (await d.repository.profitAndLossRows(d.tenantId, periodId));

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
    const rows = (await d.repository.balanceSheetRows(d.tenantId, periodId));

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
    {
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
  }
}
