import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { AccountingService } from '../../../accounting/accounting.service';
import { AnalyticsService } from '../../../analytics/analytics.service';
import { CustomerCreditService } from '../../../customer-credit/customer-credit.service';
import { PayrollService } from '../../../payroll/payroll.service';
import { SecurityService } from '../../../security/security.service';
import { ExchangeService } from '../../../exchange/exchange.service';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
  renderComposeCompanions,
  renderEnvExampleCompanions,
  renderPortainerCompanions,
  shadowCompanionEnvNames,
  shadowCompanionFor,
} from '../shadow-companions';
import { ShadowCompareService } from '../shadow.service';
import {
  WIRED_DUAL_READ_KEYS,
  buildSoakChecklist,
  renderSoakChecklistMarkdown,
} from '../soak-checklist';

/**
 * Packet51-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * finance/ops pure reads accounting/analytics/customer-credit/
 * payroll/security/exchange get companions (92 total / 276 env
 * names) and shadowReadOrNull wiring at primary read sites only,
 * comparing assembled shapes. Money/stock/write legs are never
 * shadowed/dual-executed: journal posting/delete, analytics cache
 * writes (live-only), credit grant/apply, payroll generate/
 * approve/status/salary writes, security record/block/cleanup,
 * exchange create/settle/stock/display-id mint. settings.reads
 * stays deferred (repo legs INSERT create-if-missing — dual-run
 * would dual-execute a write). Env surfaces NOT edited in this
 * batch: +18 names below are the packet51 coordinator append
 * list (empty/OFF); surfaces still carry 258. Diffs hashed, raw
 * values never logged; kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'accounting.reads',
  'analytics.reads',
  'customer-credit.reads',
  'payroll.reads',
  'security.reads',
  'exchange.reads',
] as const;

const flagsOff = () =>
  new ClosureFlagsService({
    env: {} as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
  });

const shadowFor = (
  key: string,
  mode: 'off' | 'on' | 'killed',
  diffSink: (event: unknown) => void = () => {},
) =>
  new ShadowCompareService({
    env: (mode === 'off'
      ? {}
      : {
          DRIZZLE_SHADOW_ENABLED: 'true',
          [`DRIZZLE_SHADOW_CLOSURE_${key.toUpperCase().replace(/[.-]/g, '_')}`]:
            'true',
          [`DRIZZLE_SHADOW_CLOSURE_${key
            .toUpperCase()
            .replace(/[.-]/g, '_')}_TENANTS`]: TENANT,
          ...(mode === 'killed' ? { DRIZZLE_SHADOW_KILL_SWITCH: 'true' } : {}),
        }) as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
    diffSink: diffSink as never,
    rng: () => 0,
  });

describe('packet51-G companions + surfaces (OFF, +18 pending coordinator)', () => {
  it('6 tranche closures dual-read eligible, wired, checklist OFF', () => {
    for (const key of TRANCHE) {
      expect(shadowCompanionFor(key)?.mode).toBe('dual-read');
      expect(assertDualReadEligible(key).class).toBe('high-traffic-read');
      expect(WIRED_DUAL_READ_KEYS).toContain(key);
      const checklist = buildSoakChecklist(key);
      expect(checklist.shadowWired).toBe(true);
      expect(checklist.env.shadowCompanions).toHaveLength(3);
      expect(checklist.preconditions.some((g) => g.id === 'C-P8-wiring')).toBe(
        false,
      );
      expect(renderSoakChecklistMarkdown(checklist)).toContain(
        'Flag state today: OFF',
      );
    }
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces // +18 packet53-G, surfaces pending coordinator
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Money/stock/write legs of this tranche + deferred settings.
    for (const key of [
      'accounting.journal-posting',
      'customer-credit.grant-spend',
      'payroll.generate-pay',
      'exchange.create',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('first 276 OFF verbatim on surfaces; tranche appended, none =true', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 276).join('\n'),
    );
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 276).join('\n'),
      );
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; value?: string }>;
    };
    for (const name of allShadowCompanionEnvNames().slice(0, 276)) {
      const found = stack.env.find((e) => e.name === name);
      expect(found).toBeDefined();
      expect(found?.default ?? found?.value).toBe('');
    }
    // Coordinator append list: exactly these 18, all empty/OFF.
    const pending = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(pending).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_READS',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ANALYTICS_READS',
      'DRIZZLE_SHADOW_CLOSURE_ANALYTICS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ANALYTICS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_CUSTOMER_CREDIT_READS',
      'DRIZZLE_SHADOW_CLOSURE_CUSTOMER_CREDIT_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_CUSTOMER_CREDIT_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_PAYROLL_READS',
      'DRIZZLE_SHADOW_CLOSURE_PAYROLL_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_PAYROLL_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_READS',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_EXCHANGE_READS',
      'DRIZZLE_SHADOW_CLOSURE_EXCHANGE_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_EXCHANGE_READS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(258, 276)).toEqual(pending);
    for (const entry of renderPortainerCompanions().slice(258, 276)) {
      expect(entry.default).toBe('');
    }
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      const distinct = new Set(
        read(rel).match(/DRIZZLE_SHADOW_CLOSURE_[A-Z0-9_]+/g) ?? [],
      );
      // docker-compose also carries shadow trios for 18 .writes
      // closures outside the companion manifest (546 + 54).
      expect(distinct.size).toBe(rel === 'docker-compose.yml' ? 600 : 546);
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_(ACCOUNTING|ANALYTICS|CUSTOMER_CREDIT|PAYROLL|SECURITY|EXCHANGE)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet51-G service wiring (Prisma live truth)', () => {
  it('accounting OFF/killed/no-tenant: repo never called; ON compared', async () => {
    const row = { id: 'je1', lines: [], period: null };
    const prisma = {
      journalEntry: {
        findMany: jest.fn(async () => [row]),
        count: jest.fn(async () => 1),
        findFirst: jest.fn(async () => row),
      },
    } as never;

    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('accounting.reads', mode);
      const svc = new AccountingService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = {
        listEntries: jest.fn(async () => ({ data: [row], total: 1 })),
        getEntry: jest.fn(async () => row),
      };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      await expect(
        inTenant(() => svc.findAllEntries(1, 10)),
      ).resolves.toMatchObject({ total: 1 });
      await shadow.drain();
      expect(repo.listEntries).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }

    const shadowOn = shadowFor('accounting.reads', 'on');
    const svcPublic = new AccountingService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = {
      listEntries: jest.fn(async () => ({ data: [row], total: 1 })),
    };
    (svcPublic as never as { drizzleReads: unknown }).drizzleReads = repoPublic;
    await svcPublic.findAllEntries(1, 10);
    await shadowOn.drain();
    expect(repoPublic.listEntries).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('accounting.reads', 'on', (e) => events.push(e));
    const svc = new AccountingService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = {
      listEntries: jest.fn(async () => ({ data: [row], total: 1 })),
      getEntry: jest.fn(async () => row),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await inTenant(() => svc.findAllEntries(1, 10, 'per1'));
    await expect(inTenant(() => svc.getEntry('je1'))).resolves.toEqual(row);
    await shadow.drain();
    expect(repo.listEntries).toHaveBeenCalledWith(TENANT, 1, 10, 'per1');
    expect(repo.getEntry).toHaveBeenCalledWith(TENANT, 'je1');
    expect(events).toHaveLength(0);
  });

  it('analytics/customer-credit ON: assembled zero-diff, cache live-only', async () => {
    const aggregates = {
      orderAgg: { _count: 2, _sum: { total: '300' } },
      revenueAgg: { _sum: { amount: '300' } },
      refundAgg: { _sum: { amount: '0' } },
    };
    const cache = {
      get: jest.fn(async () => null),
      set: jest.fn(async () => {}),
    };
    const aShadow = shadowFor('analytics.reads', 'on');
    const analytics = new AnalyticsService(
      {
        order: { aggregate: jest.fn(async () => aggregates.orderAgg) },
        payment: { aggregate: jest.fn(async () => aggregates.revenueAgg) },
        refund: { aggregate: jest.fn(async () => aggregates.refundAgg) },
        $queryRawUnsafe: jest.fn(async () => [
          { date: '2026-12-18', revenue: '300' },
        ]),
      } as never,
      cache as never,
      undefined,
      flagsOff(),
      aShadow,
    );
    const aRepo = {
      salesAggregates: jest.fn(async () => aggregates),
      revenueTrend: jest.fn(async () => [
        { date: '2026-12-18', revenue: '300' },
      ]),
      marketingKpi: jest.fn(async () => []),
      trafficSources: jest.fn(async () => []),
    };
    (analytics as never as { drizzleReads: unknown }).drizzleReads = aRepo;
    await expect(inTenant(() => analytics.getSalesKpi())).resolves.toEqual({
      totalRevenue: 300,
      totalOrders: 2,
      aov: 150,
      refundRate: 0,
      totalRefunds: 0,
    });
    await expect(inTenant(() => analytics.getRevenueTrend())).resolves.toEqual({
      data: [{ date: '2026-12-18', revenue: 300 }],
    });
    await aShadow.drain();
    expect(aRepo.salesAggregates).toHaveBeenCalledWith(TENANT, null, null);
    expect(aRepo.revenueTrend).toHaveBeenCalledWith(TENANT, null, null);
    expect(cache.set).toHaveBeenCalledTimes(2);

    const entry = { id: 'cc1', amount: '50.25' };
    const cShadow = shadowFor('customer-credit.reads', 'on');
    const credit = new CustomerCreditService(
      {
        customerCreditEntry: {
          aggregate: jest.fn(async () => ({ _sum: { amount: '50.25' } })),
          findMany: jest.fn(async () => [entry]),
        },
      } as never,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      cShadow,
    );
    const cRepo = {
      balanceSumText: jest.fn(async () => '50.25'),
      profile: jest.fn(async () => ({ sumText: '50.25', entries: [entry] })),
    };
    (credit as never as { drizzleReads: unknown }).drizzleReads = cRepo;
    await expect(inTenant(() => credit.balance('cust1'))).resolves.toBe(50.25);
    await expect(inTenant(() => credit.getProfile('cust1'))).resolves.toEqual({
      balance: 50.25,
      entries: [entry],
    });
    await cShadow.drain();
    expect(cRepo.balanceSumText).toHaveBeenCalledWith(TENANT, 'cust1');
    expect(cRepo.profile).toHaveBeenCalledWith(TENANT, 'cust1');
  });

  it('payroll ON: structure/list/payslip/payments/history zero-diff', async () => {
    const structure = { id: 'ss1', employeeId: 'emp1', isActive: true };
    const payslip = {
      id: 'ps1',
      employee: { id: 'emp1', employeeId: 'E1', betterAuthUserId: null },
      items: [],
    };
    const payment = { id: 'pp1', payslipId: 'ps1', amount: '100' };
    const agg = (amount: string) => ({ _sum: { amount } });
    const shadow = shadowFor('payroll.reads', 'on');
    const svc = new PayrollService(
      {
        salaryStructure: {
          findFirst: jest.fn(async () => structure),
          findMany: jest.fn(async () => [structure]),
        },
        employee: { findFirst: jest.fn(async () => ({ id: 'emp1' })) },
        payslip: {
          findMany: jest.fn(async () => [payslip]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => payslip),
          groupBy: jest.fn(async () => [{ employeeId: 'emp1' }]),
          aggregate: jest.fn(async (args: { _sum: Record<string, unknown> }) =>
            'totalEarnings' in args._sum
              ? { _sum: { totalEarnings: '120' } }
              : 'totalDeductions' in args._sum
                ? { _sum: { totalDeductions: '20' } }
                : { _sum: { netPay: '100' } },
          ),
        },
        payslipItem: { aggregate: jest.fn(async () => agg('0')) },
        payrollPayment: {
          aggregate: jest.fn(async () => agg('100')),
          findMany: jest.fn(async () => [payment]),
        },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      activeStructure: jest.fn(async () => structure),
      listPayslips: jest.fn(async () => ({
        data: [payslip],
        total: 1,
        summaryRaw: {
          employeeCount: 1,
          totalEarnings: '120',
          totalDeductions: '20',
          netPay: '100',
          totalCommission: '0',
          totalPaid: '100',
        },
      })),
      findPayslip: jest.fn(async () => payslip),
      getPayments: jest.fn(async () => [payment]),
      structureHistory: jest.fn(async () => [structure]),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(
      inTenant(() => svc.getSalaryStructure('emp1')),
    ).resolves.toEqual(structure);
    await expect(
      inTenant(() => svc.findAllPayslips(1, 20)),
    ).resolves.toMatchObject({ meta: { total: 1 } });
    await expect(inTenant(() => svc.findPayslip('ps1'))).resolves.toEqual(
      payslip,
    );
    await expect(inTenant(() => svc.getPayments('ps1'))).resolves.toEqual([
      payment,
    ]);
    await expect(
      inTenant(() => svc.getSalaryStructureHistory('emp1')),
    ).resolves.toEqual([structure]);
    await shadow.drain();
    expect(repo.activeStructure).toHaveBeenCalledWith(TENANT, 'emp1');
    expect(repo.listPayslips).toHaveBeenCalledWith(
      TENANT,
      1,
      20,
      undefined,
      undefined,
    );
    expect(repo.findPayslip).toHaveBeenCalledWith(TENANT, 'ps1');
    expect(repo.getPayments).toHaveBeenCalledWith(TENANT, 'ps1');
    expect(repo.structureHistory).toHaveBeenCalledWith(TENANT, 'emp1');
  });

  it('security/exchange ON: hashed diff only, raw values never logged', async () => {
    const sShadow = shadowFor('security.reads', 'on');
    const counts = [3, 1, 2, 1];
    let i = 0;
    const security = new SecurityService(
      {
        blockedIp: { count: jest.fn(async () => counts[i++]) },
        blockedPhone: { count: jest.fn(async () => counts[i++]) },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      sShadow,
    );
    const sRepo = {
      getAutoBlockStats: jest.fn(async () => ({
        ipBlocks: { total: 3, auto: 1 },
        phoneBlocks: { total: 2, auto: 1 },
      })),
    };
    (security as never as { drizzleReads: unknown }).drizzleReads = sRepo;
    try {
      await expect(
        inTenant(() => security.getAutoBlockStats()),
      ).resolves.toEqual({
        ipBlocks: { total: 3, auto: 1 },
        phoneBlocks: { total: 2, auto: 1 },
      });
      await sShadow.drain();
      expect(sRepo.getAutoBlockStats).toHaveBeenCalledWith(TENANT);
    } finally {
      security.onModuleDestroy();
    }

    const events: unknown[] = [];
    const eShadow = shadowFor('exchange.reads', 'on', (e) => events.push(e));
    const exchange = new ExchangeService(
      {
        order: {
          findFirst: jest.fn(async () => ({
            id: 'ord1',
            displayId: 'ORD-SECRET-777',
            kind: 'SALE',
            total: '500',
            trashedAt: null,
          })),
          aggregate: jest.fn(async () => ({
            _sum: { exchangedCreditAmount: '0' },
          })),
        },
        payment: {
          aggregate: jest.fn(async () => ({ _sum: { amount: '500' } })),
        },
        refund: {
          aggregate: jest.fn(async () => ({ _sum: { amount: '0' } })),
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      eShadow,
    );
    const eRepo = {
      settlementPreview: jest.fn(async () => ({
        order: {
          id: 'ord1',
          displayId: 'ORD-SECRET-888',
          total: '500',
          trashedAt: null,
        },
        paidSum: '500',
        priorCreditSum: '0',
        refundedSum: '0',
      })),
    };
    (exchange as never as { drizzleReads: unknown }).drizzleReads = eRepo;
    const result = await inTenant(() => exchange.getSettlementPreview('ord1'));
    expect(result.displayId).toBe('ORD-SECRET-777');
    expect(result.creditAvailable).toBe(500);
    await eShadow.drain();
    expect(eRepo.settlementPreview).toHaveBeenCalledWith(TENANT, 'ord1');
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('ORD-SECRET-777');
    expect(serialized).not.toContain('ORD-SECRET-888');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });
});
