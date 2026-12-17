// ── Read models (§3, §14.4): overview KPIs + invoice list + waterfall.
//
// Stock balances (COD Outstanding) use CURRENT effective values; flow KPIs
// (Settled This Period, Courier Cost) use effective values dated at the
// settlement event, so a closed period is never restated.

import { Injectable } from '@nestjs/common';
import { Inject, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { courierSettlementDrizzleRead } from './courier-settlement-drizzle.repository';

import { PrismaService } from '../prisma/prisma.service';
import { round2 } from './accounting/courier-accounting';
import { codPosition, outstandingCod, payableToCourier } from './economics';
import { FINALIZED_INVOICE_STATES } from './cost-projection';
import {
  accountFilter,
  DRAFT_INVOICE_STATES,
  type BalanceQuery,
  type InvoiceListQuery,
} from './overview-query';

export { accountFilter, DRAFT_INVOICE_STATES } from './overview-query';
export type { BalanceQuery, InvoiceListQuery } from './overview-query';

const FINALIZED = [...FINALIZED_INVOICE_STATES];

@Injectable()
export class CourierSettlementOverviewService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  async listInvoices(query: InvoiceListQuery) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 25));
    const where: Record<string, unknown> = {};
    if (query.draft === true) {
      where.state = { in: DRAFT_INVOICE_STATES };
    } else if (query.state) {
      where.state = query.state;
    }
    if (query.courier) where.courier = query.courier;
    const account = accountFilter(query.credentialSetId);
    if (account !== undefined) where.credentialSetId = account;
    if (query.search) {
      where.OR = [
        { displayId: { contains: query.search, mode: 'insensitive' } },
        { invoiceNo: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query.from || query.to) {
      where.invoiceDate = {
        ...(query.from ? { gte: new Date(query.from) } : {}),
        ...(query.to ? { lte: new Date(query.to) } : {}),
      };
    }

    const drizzle = courierSettlementDrizzleRead(this.database, this.flags);
    const [total, items] = drizzle
      ? await drizzle.repository
          .listInvoicesRaw(drizzle.tenantId, query, page, limit)
          .then((r) => [r.total, r.items] as const)
      : await Promise.all([
      this.prisma.courierSettlementInvoice.count({ where }),
      this.prisma.courierSettlementInvoice.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          displayId: true,
          courier: true,
          provider: true,
          credentialSetId: true,
          invoiceNo: true,
          invoiceDate: true,
          rowCount: true,
          state: true,
          accountingStatus: true,
          effectiveTotals: true,
          isRevision: true,
          finalizedAt: true,
          createdAt: true,
          _count: { select: { exceptions: true } },
        },
      }),
    ]);

    return {
      data: items.map((i) => ({
        ...i,
        effectiveTotals: i.effectiveTotals ?? null,
        openExceptions: i._count.exceptions,
      })),
      meta: { page, limit, total, pages: Math.ceil(total / limit) },
    };
  }

  async getOverview(query: InvoiceListQuery) {
    const from = query.from ? new Date(query.from) : startOfMonth(new Date());
    const to = query.to ? new Date(query.to) : new Date();

    const account = accountFilter(query.credentialSetId);
    const drizzle = courierSettlementDrizzleRead(this.database, this.flags);
    let byState: { state: string; _count: { _all: number } }[];
    let exceptionCounts: { severity: string; status: string; _count: { _all: number } }[];
    let flowSums: { _sum: Record<string, unknown> };
    let flowPositive: { _sum: { effectiveNet: unknown } };
    let flowNegative: { _sum: { effectiveNet: unknown } };
    let shippingCharge: { _sum: { shippingCharge: unknown } };
    let accountGroups: {
      credentialSetId: string | null;
      _count: { _all: number };
      _sum: Record<string, unknown>;
    }[];
    let invariantCharges: unknown;
    if (drizzle) {
      const raw = await drizzle.repository.overviewRaw(drizzle.tenantId, from, to, account);
      byState = raw.byState as typeof byState;
      exceptionCounts = raw.exceptionCounts as typeof exceptionCounts;
      flowSums = { _sum: raw.flowSums };
      flowPositive = { _sum: { effectiveNet: raw.flowPositiveNet } };
      flowNegative = { _sum: { effectiveNet: raw.flowNegativeNet } };
      shippingCharge = { _sum: { shippingCharge: raw.shippingCharge } };
      accountGroups = raw.accountGroups as typeof accountGroups;
      invariantCharges = raw.invariantCharges;
    } else {
      const invoiceAccountWhere =
        account === undefined ? {} : { credentialSetId: account };
      [byState, exceptionCounts] = await Promise.all([
        this.prisma.courierSettlementInvoice.groupBy({
          by: ['state'],
          where: invoiceAccountWhere,
          _count: { _all: true },
        }),
        this.prisma.courierSettlementException.groupBy({
          by: ['severity', 'status'],
          where:
            account === undefined
              ? {}
              : { invoice: { credentialSetId: account } },
          _count: { _all: true },
        }),
      ]);

      // Flow: settled this period from finalized rows whose invoice finalized in
      // range. Aggregated in the DB — loading every contributing row scales with
      // total history, not with the answer size (§14/§16).
      const flowWhere = {
        supersededByRowId: null,
        rowClass: 'DATA' as const,
        ...(account === undefined ? {} : { credentialSetId: account }),
        invoice: { state: { in: FINALIZED }, finalizedAt: { gte: from, lte: to } },
      };
      [flowSums, flowPositive, flowNegative] = await Promise.all([
        this.prisma.courierSettlementRow.aggregate({
          where: flowWhere,
          _sum: { effectiveCollected: true, effectiveCharges: true, effectiveNet: true },
        }),
        this.prisma.courierSettlementRow.aggregate({
          where: { ...flowWhere, effectiveNet: { gt: 0 } },
          _sum: { effectiveNet: true },
        }),
        this.prisma.courierSettlementRow.aggregate({
          where: { ...flowWhere, effectiveNet: { lt: 0 } },
          _sum: { effectiveNet: true },
        }),
      ]);
      shippingCharge = await this.prisma.order.aggregate({
        where: {
          courierSettlementRows: {
            some: {
              supersededByRowId: null,
              ...(account === undefined ? {} : { credentialSetId: account }),
              invoice: { state: { in: FINALIZED } },
            },
          },
        },
        _sum: { shippingCharge: true },
      });

      // Per-account split of the same flow window (null = legacy/default).
      // Always returned so the UI can offer the account filter/grouping
      // even when no account is selected.
      accountGroups = (await this.prisma.courierSettlementRow.groupBy({
        by: ['credentialSetId'],
        where: {
          supersededByRowId: null,
          rowClass: 'DATA' as const,
          invoice: {
            state: { in: FINALIZED },
            finalizedAt: { gte: from, lte: to },
          },
        },
        _count: { _all: true },
        _sum: {
          effectiveCollected: true,
          effectiveCharges: true,
          effectiveNet: true,
        },
      })) as unknown as typeof accountGroups;
    }
    const collected = round2(num(flowSums._sum.effectiveCollected));
    const charges = round2(num(flowSums._sum.effectiveCharges));
    const net = round2(num(flowSums._sum.effectiveNet));
    const cashReceived = round2(num(flowPositive._sum.effectiveNet));
    const cashDisbursed = round2(-num(flowNegative._sum.effectiveNet));

    const byAccount = accountGroups.map((g) => ({
      credentialSetId: g.credentialSetId ?? null,
      rows: g._count._all,
      collected: round2(num(g._sum.effectiveCollected)),
      charges: round2(num(g._sum.effectiveCharges)),
      net: round2(num(g._sum.effectiveNet)),
    }));
    const shippingMargin = round2(num(shippingCharge._sum.shippingCharge) - charges);

    const balances = await this.getBalances(query);

    return {
      range: { from, to },
      kpis: {
        settledThisPeriod: {
          net: round2(cashReceived - cashDisbursed),
          cashReceived,
          cashDisbursed,
        },
        courierCost: charges,
        shippingMargin,
        codOutstanding: balances.kpis.outstandingCod,
        awaitingSettlement: balances.kpis.awaitingSettlement,
        exceptions: {
          red: exceptionCounts.filter((e) => e.severity === 'red').reduce((s, e) => s + e._count._all, 0),
          yellow: exceptionCounts.filter((e) => e.severity === 'yellow').reduce((s, e) => s + e._count._all, 0),
          open: exceptionCounts.filter((e) => e.status === 'open').reduce((s, e) => s + e._count._all, 0),
        },
      },
      waterfall: { expected: collected, collected, charges, net, cashReceived, cashDisbursed },
      invoicesByState: Object.fromEntries(byState.map((s) => [s.state, s._count._all])),
      byAccount,
      // Stock vs flow invariant: current effective == Σ over all periods.
      invariant: drizzle
        ? (() => {
            const current = round2(num(invariantCharges));
            return {
              currentEffectiveCharges: current,
              periodCharges: charges,
              equal: Math.abs(current - charges) < 1e-6,
            };
          })()
        : await this.verifyFlowInvariant(charges, account),
    };
  }

  /** COD Outstanding + Awaiting Settlement + payable (§3). */
  async getBalances(query: BalanceQuery) {
    const where: Record<string, unknown> = {
      paymentOptionType: 'CASH_ON_DELIVERY',
      trashedAt: null,
      NOT: { status: { name: 'Cancelled' } },
    };
    const account = accountFilter(query.credentialSetId);
    if (query.courier || account !== undefined) {
      where.dispatches = {
        some: {
          ...(query.courier ? { courier: query.courier } : {}),
          ...(account === undefined ? {} : { credentialSetId: account }),
        },
      };
    }

    const drizzle = courierSettlementDrizzleRead(this.database, this.flags);
    const orders = drizzle
      ? await drizzle.repository.balancesOrders(drizzle.tenantId, query)
      : await this.prisma.order.findMany({
      where,
      select: {
        id: true,
        displayId: true,
        total: true,
        courierStatus: true,
        payments: { select: { amount: true, status: true, appliedCreditAmount: true, gatewayCode: true } },
        status: { select: { name: true } },
        courierSettlementRows: {
          where: {
            supersededByRowId: null,
            rowClass: 'DATA',
            ...(account === undefined ? {} : { credentialSetId: account }),
            invoice: { state: { in: FINALIZED } },
          },
          select: { effectiveCollected: true, effectiveCharges: true, effectiveNet: true, invoiceId: true, credentialSetId: true },
        },
      },
      take: 5000,
    });

    let outstandingCodTotal = 0;
    let payableTotal = 0;
    let awaitingSettlement = 0;
    let collectedNotRemitted = 0;
    let notYetCollected = 0;

    const perOrder = orders.map((o) => {
      const expected = expectedCodOf(o);
      const rows = o.courierSettlementRows;
      const collected = round2(rows.reduce((s, r) => s + num(r.effectiveCollected), 0));
      const charges = round2(rows.reduce((s, r) => s + num(r.effectiveCharges), 0));
      const net = round2(rows.reduce((s, r) => s + num(r.effectiveNet), 0));
      const pos = codPosition({ expectedCod: expected, charges, netCashMovement: net });
      const outstanding = outstandingCod(pos);
      const payable = payableToCourier(pos);

      outstandingCodTotal = round2(outstandingCodTotal + outstanding);
      payableTotal = round2(payableTotal + payable);
      if (rows.length === 0) {
        awaitingSettlement = round2(awaitingSettlement + expected);
      }
      notYetCollected = round2(notYetCollected + Math.max(expected - collected, 0));
      collectedNotRemitted = round2(collectedNotRemitted + Math.max(collected - charges - net, 0));

      return {
        orderId: o.id,
        displayId: o.displayId,
        expectedCod: expected,
        collected,
        charges,
        net,
        codPosition: pos,
        outstandingCod: outstanding,
        payableToCourier: payable,
        settlementRows: rows.length,
      };
    });

    return {
      kpis: { outstandingCod: outstandingCodTotal, payableToCourier: payableTotal, awaitingSettlement },
      buckets: { notYetCollected, collectedNotRemitted },
      orders: perOrder.filter((o) => o.outstandingCod > 0 || o.codPosition < 0 || o.settlementRows > 0),
    };
  }

  /** Σ over all finalized periods must equal the current effective cost. */
  private async verifyFlowInvariant(
    periodCharges: number,
    account?: string | null,
  ) {
    const agg = await this.prisma.courierSettlementRow.aggregate({
      where: {
        supersededByRowId: null,
        rowClass: 'DATA',
        ...(account === undefined ? {} : { credentialSetId: account }),
        invoice: { state: { in: FINALIZED } },
      },
      _sum: { effectiveCharges: true },
    });
    const current = round2(num(agg._sum.effectiveCharges));
    return {
      currentEffectiveCharges: current,
      periodCharges,
      equal: Math.abs(current - periodCharges) < 1e-6,
    };
  }
}

function expectedCodOf(order: {
  total: unknown;
  courierStatus?: unknown;
  payments: { amount: unknown; status: string; appliedCreditAmount?: unknown; gatewayCode?: unknown }[];
}): number {
  // Task 10 (owner-locked): approval_pending NEVER settles — unsettled
  // courier statuses yield no COD expectation (mirrors economics.expectedCod).
  const courierStatus = String((order as { courierStatus?: unknown }).courierStatus ?? '').trim().toLowerCase();
  if (courierStatus === 'exceptional' || (courierStatus !== '' && courierStatus.endsWith('_approval_pending'))) {
    return 0;
  }
  // D-C actuals-only ledger: derived due (total − ΣPAID − ΣappliedCredit),
  // floored at 0 — mirrors CodMismatchService systemDue, EXCEPT
  // courier_settlement PAID rows are excluded (settlement money is already
  // reconciled in journals; gross expectation ≠ customer remainder).
  const paid = order.payments
    .filter((p) => p.status === 'PAID' && String((p as { gatewayCode?: unknown }).gatewayCode ?? '') !== 'courier_settlement')
    .reduce((s, p) => s + num(p.amount), 0);
  const applied = order.payments.reduce((s, p) => s + num(p.appliedCreditAmount), 0);
  return Math.max(0, round2(num(order.total) - paid - applied));
}

function num(v: unknown): number {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}
function startOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}