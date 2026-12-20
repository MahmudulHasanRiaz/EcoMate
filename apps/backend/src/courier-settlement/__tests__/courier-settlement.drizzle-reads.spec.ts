import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CourierSettlementActivityService } from '../activity.service';
import { CourierSettlementAdjustmentsService } from '../adjustments.service';
import { CourierSettlementExceptionsService } from '../exceptions.service';
import { CourierSettlementSnapshotService } from '../snapshot.service';
import { CourierSettlementOverviewService } from '../overview.service';
import { CourierSettlementReconciliationService } from '../reconciliation.service';

/**
 * Dual-path read tests (packet15-F). Fakes prove flag selection,
 * SQL/params and exact-output equivalence — NOT real-DB golden
 * proof (DEC-22), which must pass on staging before
 * 'courier-settlement.reads' is enabled anywhere. Settlement
 * writes/money posting stay Prisma pinned (see repository doc).
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTERED = {
  'courier-settlement.reads': {
    owner: 'drizzle-migration',
    description: 'Courier-settlement read closures served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'courier-settlement.reads',
  });
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function makeDatabase(handler: (sql: string, params?: unknown[]) => unknown[]) {
  const query = jest.fn(async (sql: string, params?: unknown[]) =>
    handler(sql, params),
  );
  const withTenant = jest.fn(
    async (_t: string, fn: (tx: { query: typeof query }) => Promise<unknown>, _o?: unknown) =>
      fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const ACTIVITY_ROW = {
  tenantId: TENANT_ID, id: 'act-1', invoiceId: 'inv-1', action: 'IMPORTED',
  actor: 'user-1', timestamp: new Date('2026-12-01T10:00:00.000Z'),
  detail: { rows: 3 }, dedupeKey: null,
};

describe('courier-settlement.reads dual-path', () => {
  it('flag off: Prisma path, database untouched', async () => {
    const prisma = {
      courierSettlementActivity: {
        findMany: jest.fn().mockResolvedValue([ACTIVITY_ROW]),
      },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new CourierSettlementActivityService(
      prisma as never, database as never, makeFlags({}) as never,
    );
    await expect(inTenant(() => svc.list('inv-1'))).resolves.toEqual([ACTIVITY_ROW]);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on: activity list identical shape, tenant_id = $1 bound', async () => {
    const prisma = { courierSettlementActivity: { findMany: jest.fn() } };
    const { database, query } = makeDatabase((sql) =>
      sql.includes('CourierSettlementActivity') ? [ACTIVITY_ROW] : [],
    );
    const svc = new CourierSettlementActivityService(
      prisma as never, database as never, enabled() as never,
    );
    await expect(inTenant(() => svc.list('inv-1'))).resolves.toEqual([ACTIVITY_ROW]);
    expect(prisma.courierSettlementActivity.findMany).not.toHaveBeenCalled();
    expect(query.mock.calls[0][0]).toContain('tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'inv-1']);
  });

  it('enabled but unwired throws instead of silent Prisma fallback', async () => {
    const svc = new CourierSettlementActivityService(
      {} as never, undefined, enabled() as never,
    );
    await expect(inTenant(() => svc.list('inv-1'))).rejects.toThrow(
      'not wired into CourierSettlementModule',
    );
  });

  it('adjustments list: Decimal difference exact via ::text', async () => {
    const row = {
      tenantId: TENANT_ID, id: 'adj-1', invoiceId: 'inv-1', rowId: null,
      orderId: null, adjustmentClass: 'settlement', field: 'net',
      originalValue: '100.00', adjustedValue: '90.50', difference: '-9.50',
      reason: 'short', counterpart: 'net', userId: 'u1', journalEntryId: null,
      createdAt: new Date('2026-12-02T00:00:00.000Z'),
      reversalOfId: null, reversedById: null,
    };
    const { database, query } = makeDatabase(() => [row]);
    const svc = new CourierSettlementAdjustmentsService(
      {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never, undefined, database as never, enabled() as never,
    );
    const out = await inTenant(() => svc.list('inv-1'));
    expect(out[0].difference).toBeInstanceOf(Prisma.Decimal);
    expect(out[0].difference.toString()).toBe('-9.5');
    expect(query.mock.calls[0][0]).toContain('"difference"::text');
  });

  it('exceptions list: nested invoice/row shape', async () => {
    const row = {
      id: 'exc-1', invoiceId: 'inv-1', rowId: 'row-1', orderId: null,
      ruleId: 'NO_MATCH', severity: 'red', blocked: true, status: 'open',
      message: 'no match', context: {}, createdAt: new Date(),
      resolvedAt: null, resolvedBy: null,
      invoice__displayId: 'CS-1', invoice__courier: 'pathao',
      invoice__state: 'ISSUE_FOUND', invoice__provider: null,
      row__rowNumber: 7, row__identifier: 'CN123', row__matchMethod: 'none',
    };
    const { database } = makeDatabase(() => [row]);
    const svc = new CourierSettlementExceptionsService(
      {} as never, {} as never, database as never, enabled() as never,
    );
    const out = await inTenant(() => svc.list('inv-1', 'open'));
    expect(out[0].invoice).toEqual({
      displayId: 'CS-1', courier: 'pathao', state: 'ISSUE_FOUND', provider: null,
    });
    expect(out[0].row).toEqual({
      rowNumber: 7, identifier: 'CN123', matchMethod: 'none',
    });
  });

  it('snapshot getEffective: totals identical to Prisma aggregate path', async () => {
    const prisma = {
      courierSettlementInvoice: {
        findFirst: jest.fn().mockResolvedValue({
          state: 'ACCOUNTING_POSTED', accountingStatus: 'POSTED',
        }),
      },
      courierSettlementRow: {
        aggregate: jest
          .fn()
          .mockResolvedValueOnce({
            _sum: {
              effectiveCollected: new Prisma.Decimal('1000.00'),
              effectiveCharges: new Prisma.Decimal('120.00'),
              effectiveNet: new Prisma.Decimal('870.00'),
            },
          })
          .mockResolvedValueOnce({ _sum: { effectiveNet: new Prisma.Decimal('900.00') } })
          .mockResolvedValueOnce({ _sum: { effectiveNet: new Prisma.Decimal('-30.00') } }),
        groupBy: jest.fn().mockResolvedValue([
          { supersededByRowId: null, _count: { _all: 5 } },
          { supersededByRowId: 'row-x', _count: { _all: 2 } },
        ]),
      },
    };
    const off = new CourierSettlementSnapshotService(prisma as never);
    const expected = await inTenant(() => off.getEffective('inv-1'));

    const { database } = makeDatabase((sql) =>
      sql.includes('CourierSettlementInvoice')
        ? [{ state: 'ACCOUNTING_POSTED', accountingStatus: 'POSTED' }]
        : [{
            collected: '1000.00', charges: '120.00', net: '870.00',
            positive: '900.00', negative: '-30.00',
            currentRows: 5, supersededRows: 2,
          }],
    );
    const on = new CourierSettlementSnapshotService(
      {} as never, database as never, enabled() as never,
    );
    await expect(inTenant(() => on.getEffective('inv-1'))).resolves.toEqual(expected);
  });

  it('finance rules: versions nested parent-first, Decimal thresholds', async () => {
    const rule = {
      tenantId: TENANT_ID, id: 'rule-1', courier: 'pathao', format: null,
      netRule: 'collected_minus_charges', chargeComponents: [],
      residualThreshold: '100.00', tolerance: '1.00', identifierOrder: [],
      isPrecedence: 0, version: 2, note: null, approved: true,
      approvedById: 'u1', approvedAt: new Date(), createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { database } = makeDatabase((sql) =>
      sql.includes('FinanceRuleVersion')
        ? [{
            ruleId: 'rule-1', version: 1, snapshot: {}, approvedById: 'u1',
            approvedAt: new Date(), createdAt: new Date(),
          }]
        : [rule],
    );
    const svc = new CourierSettlementReconciliationService(
      {} as never, {} as never, {} as never, {} as never,
      database as never, enabled() as never,
    );
    const out = await inTenant(() => svc.listFinanceRules());
    expect(out[0].residualThreshold.toString()).toBe('100');
    expect(out[0].versions).toHaveLength(1);
    expect(out[0].versions[0].version).toBe(1);
  });

  it('overview listInvoices + getBalances shapes', async () => {
    const { database, query } = makeDatabase((sql) => {
      if (sql.includes('count(*)::text AS total')) return [{ total: '1' }];
      if (sql.includes('exceptionCount')) {
        return [{
          id: 'inv-1', displayId: 'CS-1', courier: 'pathao', provider: null,
          credentialSetId: null, invoiceNo: null,
          invoiceDate: new Date('2026-12-01T00:00:00.000Z'), rowCount: 3,
          state: 'ACCOUNTING_POSTED', accountingStatus: 'POSTED',
          effectiveTotals: null, isRevision: false, finalizedAt: null,
          createdAt: new Date(), exceptionCount: 2,
        }];
      }
      if (sql.includes('FROM "Order" o')) {
        return [{
          id: 'ord-1', displayId: 'O-1', total: '500.00',
          courierStatus: 'delivered', status__name: 'Delivered',
        }];
      }
      if (sql.includes('FROM "Payment"')) return [];
      if (sql.includes('CourierSettlementRow')) {
        return [{
          orderId: 'ord-1', effectiveCollected: '500.00',
          effectiveCharges: '60.00', effectiveNet: '440.00',
          invoiceId: 'inv-1', credentialSetId: null,
        }];
      }
      return [];
    });
    const svc = new CourierSettlementOverviewService(
      {} as never, database as never, enabled() as never,
    );
    const list = await inTenant(() => svc.listInvoices({ search: 'CS%' }));
    expect(list.meta.total).toBe(1);
    expect(list.data[0].openExceptions).toBe(2);
    // search wildcards escaped, bound as parameter
    const searchCall = query.mock.calls.find((c) => String(c[0]).includes('ILIKE'));
    expect(searchCall?.[1]).toContain('%CS\\%%');

    const balances = await inTenant(() => svc.getBalances({}));
    expect(balances.orders).toHaveLength(1);
    expect(balances.orders[0].settlementRows).toBe(1);
    expect(balances.kpis.outstandingCod).toBe(0);
  });
});
