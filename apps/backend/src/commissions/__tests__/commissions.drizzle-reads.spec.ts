import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CommissionReportsService } from '../commission-reports.service';
import { CommissionRulesService } from '../commission-rules.service';
import { CommissionsService } from '../commissions.service';

/**
 * Dual-path read tests (packet15-F). Fakes prove flag selection,
 * SQL/params and exact-output equivalence — NOT real-DB golden
 * proof (DEC-22), which must pass on staging before
 * 'commissions.reads' is enabled anywhere. Engine crediting,
 * reversals and rule writes stay Prisma pinned.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTERED = {
  'commissions.reads': {
    owner: 'drizzle-migration',
    description: 'Commissions read closures served by Drizzle.',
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
    DRIZZLE_CLOSURES: 'commissions.reads',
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

describe('commissions.reads dual-path', () => {
  it('flag off: purposes via Prisma, database untouched', async () => {
    const prisma = {
      orderStatus: {
        findMany: jest.fn().mockResolvedValue([{ id: 's1', name: 'Confirmed', color: '#000' }]),
      },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new CommissionRulesService(
      prisma as never, database as never, makeFlags({}) as never,
    );
    await expect(inTenant(() => svc.listCommissionablePurposes())).resolves.toHaveLength(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but unwired throws instead of silent Prisma fallback', async () => {
    const svc = new CommissionReportsService({} as never, undefined, enabled() as never);
    await expect(inTenant(() => svc.summary({}))).rejects.toThrow(
      'not wired into CommissionsModule',
    );
  });

  it('summary: identical totals/purposes on both paths', async () => {
    const prisma = {
      commissionLedgerV2: {
        groupBy: jest
          .fn()
          .mockResolvedValueOnce([
            { employeeId: 'emp-1', _sum: { amount: new Prisma.Decimal('150.00') }, _count: { _all: 3 } },
          ])
          .mockResolvedValueOnce([
            { employeeId: 'emp-1', purpose: 'Delivered', _sum: { amount: new Prisma.Decimal('150.00') }, _count: { _all: 3 } },
          ])
          .mockResolvedValueOnce([
            { employeeId: 'emp-1', _sum: { amount: new Prisma.Decimal('50.00') } },
          ]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }),
      },
      employee: {
        findMany: jest.fn().mockResolvedValue([{
          id: 'emp-1', employeeId: 'E-1', betterAuthUserId: 'central-1',
          profilePictureUrl: null, department: { name: 'Sales' },
        }]),
      },
      userProfile: {
        findMany: jest.fn().mockResolvedValue([{
          betterAuthUserId: 'central-1', firstName: 'A', lastName: 'B',
          email: 'a@b.c',
        }]),
      },
    };
    const off = new CommissionReportsService(prisma as never);
    const expected = await inTenant(() => off.summary({}));

    let ledgerCalls = 0;
    const { database, query } = makeDatabase((sql) => {
      if (sql.includes('GROUP BY l."employeeId", l.purpose')) {
        return [{ employeeId: 'emp-1', purpose: 'Delivered', amount: '150.00', n: 3 }];
      }
      if (sql.includes('payslipId" IS NOT NULL')) {
        return [{ employeeId: 'emp-1', amount: '50.00' }];
      }
      if (sql.includes('CommissionLedgerV2')) {
        ledgerCalls += 1;
        return [{ employeeId: 'emp-1', amount: '150.00', n: 3 }];
      }
      if (sql.includes('FROM "Employee" e')) {
        return [{
          id: 'emp-1', employeeId: 'E-1', betterAuthUserId: 'central-1',
          profilePictureUrl: null, departmentName: 'Sales',
        }];
      }
      if (sql.includes('FROM "User"')) {
        return [{
          betterAuthUserId: 'central-1', firstName: 'A', lastName: 'B',
          email: 'a@b.c',
        }];
      }
      return [];
    });
    const on = new CommissionReportsService(
      {} as never, database as never, enabled() as never,
    );
    await expect(inTenant(() => on.summary({}))).resolves.toEqual(expected);
    expect(ledgerCalls).toBe(1);
    for (const call of query.mock.calls) {
      expect(String(call[0])).toContain('tenant_id = $1');
      expect((call[1] as unknown[])[0]).toBe(TENANT_ID);
    }
  });

  it('drilldown + trend shapes, Decimal exact', async () => {
    const { database } = makeDatabase((sql) => {
      if (sql.includes('count(*)::text AS total')) {
        return [{ total: '1', amount: '25.50' }];
      }
      if (sql.includes('"periodKey"') && !sql.includes('LEFT JOIN')) {
        return [{
          amount: '25.50',
          qualifiedAt: new Date('2026-12-01T00:00:00.000Z'),
          periodKey: '2026-12-01',
        }];
      }
      return [{
        id: 'led-1', orderId: 'ord-1', purpose: 'Delivered', amount: '25.50',
        qualifiedAt: new Date('2026-12-01T00:00:00.000Z'), status: 'approved',
        order__displayId: 'O-1', order__total: '1000.00',
        order__statusName: 'Delivered',
      }];
    });
    const svc = new CommissionReportsService(
      {} as never, database as never, enabled() as never,
    );
    const drill = await inTenant(() => svc.drilldown({ employeeId: 'emp-1' }));
    expect(drill.data[0].amount).toBe(25.5);
    expect(drill.meta.totalAmount).toBe(25.5);
    const trend = await inTenant(() => svc.trend({ days: 7 }));
    expect(trend.totals.totalEarned).toBe(25.5);
    expect(trend.data[0].periodKey).toBe('2026-12-01');
  });

  it('earningDetail: snapshot + reversals + rule', async () => {
    const { database } = makeDatabase((sql) => {
      if (sql.includes('CommissionReversalV2')) {
        return [{
          id: 'rev-1', amount: '5.00', reason: 'partial',
          refundedAmount: null, reversedAt: new Date(),
        }];
      }
      if (sql.includes('FROM "CommissionRuleV2" WHERE')) {
        return [{
          id: 'rule-1', name: 'D', amount: '30.00', amountType: 'fixed',
          isActive: true,
        }];
      }
      if (sql.includes('FROM "User"')) {
        return [{
          betterAuthUserId: 'central-1', firstName: 'A', lastName: 'B',
          email: 'a@b.c',
        }];
      }
      return [{
        id: 'led-1', ruleId: 'rule-1', purpose: 'Delivered',
        qualifiedAt: new Date(), amountType: 'fixed', ruleAmount: '30.00',
        valueBasis: 'order_total', sourceAmount: '1000.00', amount: '30.00',
        capApplied: false, minimumCount: null, thresholdPeriod: null,
        countAtQualification: null, periodKey: '2026-12-01',
        status: 'approved', payslipId: null, createdAt: new Date(),
        employee__id: 'emp-1', employee__employeeId: 'E-1',
        employee__betterAuthUserId: 'central-1',
        employee__departmentName: 'Sales',
        order__id: 'ord-1', order__displayId: 'O-1', order__total: '1000.00',
        order__subtotal: '900.00', order__statusName: 'Delivered',
        transition__fromStatus: 'Shipping', transition__toStatus: 'Delivered',
        transition__actorUserId: 'u1', transition__occurredAt: new Date(),
        transition__isFirstForStatus: true,
      }];
    });
    const svc = new CommissionReportsService(
      {} as never, database as never, enabled() as never,
    );
    const out = await inTenant(() => svc.earningDetail('led-1'));
    expect(out?.calculation.amount).toBe(30);
    expect(out?.reversed).toBe(5);
    expect(out?.net).toBe(25);
    expect(out?.employee.name).toBe('A B');
  });

  it('legacy listEarnings: totals + nested rule/reversals', async () => {
    const { database } = makeDatabase((sql) => {
      if (sql.includes('reversalAmount')) {
        return [{ total: '1', amount: '40.00', reversalAmount: '10.00' }];
      }
      if (sql.includes('FROM "CommissionRule" WHERE')) {
        return [{
          tenantId: TENANT_ID, id: 'rule-1', employeeId: 'emp-1',
          triggerStatusId: null, amountType: 'fixed', amount: '40.00',
          valueBasis: 'order_total', minOrderAmount: null, capPerOrder: null,
          isActive: true, createdById: null, createdAt: new Date(),
          updatedAt: new Date(),
        }];
      }
      if (sql.includes('FROM "CommissionReversal" WHERE')) {
        return [{
          id: 'rev-1', commissionEarningId: 'earn-1', amount: '10.00',
          reason: 'r', reversedAt: new Date(), reversedById: null,
        }];
      }
      return [{
        tenantId: TENANT_ID, id: 'earn-1', employeeId: 'emp-1',
        ruleId: 'rule-1', orderId: 'ord-1', amount: '40.00',
        status: 'approved', payslipId: null, createdAt: new Date(),
        employee__id: 'emp-1', employee__employeeId: 'E-1',
        order__id: 'ord-1', order__displayId: 'O-1', order__total: '800.00',
      }];
    });
    const svc = new CommissionsService(
      {} as never, {} as never, database as never, enabled() as never,
    );
    const out = await inTenant(() => svc.listEarnings({}, 1, 20));
    expect(out.meta.totals).toEqual({
      totalCommission: 40, totalReversed: 10, netPayable: 30,
    });
    expect(out.data[0].rule.id).toBe('rule-1');
    expect(out.data[0].reversals).toHaveLength(1);
    expect(out.data[0].amount.toString()).toBe('40');
  });
});
