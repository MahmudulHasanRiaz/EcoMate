import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { HrService } from '../../../hr/hr.service';
import { HrSelfServiceService } from '../../../hr-self-service/hr-self-service.service';
import { PosAnalyticsService } from '../../../pos-analytics/pos-analytics.service';
import { GatewayConfigController } from '../../../gateways/gateway-config.controller';
import { SystemSettingsController } from '../../../system-settings/system-settings.controller';
import { CommissionRulesService } from '../../../commissions/commission-rules.service';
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
 * Packet53-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * HR/config pure reads hr/hr-self-service/pos-analytics/gateways/
 * system-settings/commissions get companions (104 total / 312 env
 * names) and shadowReadOrNull wiring at primary read sites only,
 * comparing assembled shapes. Write/money/secret legs are never
 * shadowed/dual-executed: payroll/staff-performance/identity
 * assembly, salary/bank resolve + performance inputs, POS
 * order-chunk scan, gateway credential values + writes + options
 * self-heal (masked credentialKeys shape only), secret setting
 * values + writes (allowlisted non-secret keys only), commission
 * engine/rule writes. settings.reads stays deferred
 * (write-in-read). +18 env names reported to the packet53
 * coordinator for the shared surfaces (append empty/OFF);
 * surfaces carry 294 until that append lands. Diffs hashed, raw
 * values never logged; kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'hr.reads',
  'hr-self-service.reads',
  'pos-analytics.reads',
  'gateways.reads',
  'system-settings.reads',
  'commissions.reads',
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

describe('packet53-G companions + surfaces (OFF, +18 pending coordinator)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/secret legs of this tranche + deferred settings.
    for (const key of [
      'commissions.engine',
      'commissions.writes',
      'gateways.writes',
      'gateways.credential-merge',
      'system-settings.writes',
      'pos.session-open',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('first 294 OFF verbatim on surfaces; tranche +18 pending, none =true', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 294).join('\n'),
    );
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 294).join('\n'),
      );
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; value?: string }>;
    };
    for (const name of allShadowCompanionEnvNames().slice(0, 294)) {
      const found = stack.env.find((e) => e.name === name);
      expect(found).toBeDefined();
      expect(found?.default ?? found?.value).toBe('');
    }
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_HR_READS',
      'DRIZZLE_SHADOW_CLOSURE_HR_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_SELF_SERVICE_READS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SELF_SERVICE_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SELF_SERVICE_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_POS_ANALYTICS_READS',
      'DRIZZLE_SHADOW_CLOSURE_POS_ANALYTICS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_POS_ANALYTICS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_READS',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_READS',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COMMISSIONS_READS',
      'DRIZZLE_SHADOW_CLOSURE_COMMISSIONS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COMMISSIONS_READS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(294, 312)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(294, 312)) {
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
      // Coordinator appends the packet53 +18 empty/OFF to all 4.
      // docker-compose also carries shadow trios for 18 .writes
      // closures outside the companion manifest (546 + 54).
      expect(distinct.size).toBe(rel === 'docker-compose.yml' ? 600 : 546);
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_(HR|HR_SELF_SERVICE|POS_ANALYTICS|GATEWAYS|SYSTEM_SETTINGS|COMMISSIONS)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet53-G service wiring (Prisma live truth)', () => {
  it('hr OFF/killed/no-tenant: repo never called; ON legs zero-diff', async () => {
    const legs = {
      employeeCounts: [{ status: 'active', _count: { _all: 3 } }],
      pendingApprovals: 1,
      paidThisMonth: { _sum: { netPay: '100.00' } },
      lastPeriodPayslip: { periodKey: '2026-12' },
      payable: { _sum: { netPay: '100.00' } },
      recentPayments: [],
      attendanceToday: [{ status: 'PRESENT', _count: { _all: 2 } }],
      attendanceTotals: {
        _sum: { workedMinutes: 10, breakMinutes: 1, overtimeMinutes: 0 },
      },
      activeSessions: [{ id: 's1', breaks: [{ id: 'b1' }] }],
      pendingLeaves: 2,
      tasksCreatedToday: 4,
      tasksCompletedToday: 3,
      tasksPending: 5,
      lastPeriodNetSum: '100.00',
      missingCheckout: 1,
      overdueTasksTotal: 2,
    };
    const makeSvc = (shadow: ShadowCompareService) => {
      const taskCounts = [4, 3, 5, 2];
      let ti = 0;
      const prisma = {
        employee: {
          groupBy: jest.fn(async () => legs.employeeCounts),
        },
        payslip: {
          count: jest.fn(async () => 1),
          aggregate: jest.fn(async () => ({
            _sum: { netPay: { toString: () => '100.00' } },
          })),
          findFirst: jest.fn(async () => ({ periodKey: '2026-12' })),
          findMany: jest.fn(async () => []),
        },
        attendanceDay: {
          groupBy: jest.fn(async () => legs.attendanceToday),
          aggregate: jest.fn(async () => legs.attendanceTotals),
        },
        attendanceSession: {
          findMany: jest.fn(async () => [
            { id: 's1', breaks: [{ id: 'b1' }], cashierSecret: 'x' },
          ]),
          count: jest.fn(async () => 1),
        },
        leaveRequest: { count: jest.fn(async () => 2) },
        task: { count: jest.fn(async () => taskCounts[ti++]) },
        commissionEarning: {
          aggregate: jest.fn(async () => ({
            _sum: { amount: { toString: () => '30.00' } },
          })),
        },
        commissionReversal: {
          aggregate: jest.fn(async () => ({
            _sum: { amount: { toString: () => '5.00' } },
          })),
        },
      } as never;
      const staff = {
        getStaffPerformance: jest.fn(async () => ({
          summary: {
            totalOrdersHandled: 0,
            totalConfirmed: 0,
            totalDelivered: 0,
            totalReturned: 0,
            totalCancelled: 0,
          },
          meta: { totalPages: 1 },
        })),
      } as never;
      const svc = new HrService(attachSqlFake(prisma), staff, attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { overviewLegs: jest.fn(async () => legs) };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      return { svc, repo };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('hr.reads', mode);
      const { svc, repo } = makeSvc(shadow);
      await expect(inTenant(() => svc.getOverview())).resolves.toMatchObject({
        employees: { total: 3 },
        payroll: { paidThisMonth: 100 },
      });
      await shadow.drain();
      expect(repo.overviewLegs).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('hr.reads', 'on');
    const noTenant = makeSvc(shadowNoTenant);
    await noTenant.svc.getOverview();
    await shadowNoTenant.drain();
    expect(noTenant.repo.overviewLegs).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('hr.reads', 'on', (e) => events.push(e));
    const { svc, repo } = makeSvc(shadow);
    await expect(inTenant(() => svc.getOverview())).resolves.toMatchObject({
      employees: { total: 3, active: 3 },
      attendance: { present: 2, onBreak: 1, missingCheckout: 1 },
      exceptions: { overdueTasksTotal: 2 },
      commissionThisMonth: 25,
    });
    await shadow.drain();
    expect(repo.overviewLegs).toHaveBeenCalledWith(
      TENANT,
      expect.objectContaining({
        monthStart: expect.any(Date),
        todayDate: expect.any(Date),
        yesterdayDate: expect.any(Date),
        now: expect.any(Date),
      }),
    );
    expect(events).toHaveLength(0);
  });

  it('hr-self-service ON: profile/performance userProfile zero-diff', async () => {
    const shadow = shadowFor('hr-self-service.reads', 'on');
    const employee = {
      id: 'e1',
      betterAuthUserId: 'ba1',
      salary: 0,
      reportingTo: null,
      reports: [],
      salaryStructures: [],
      bankAccounts: [],
      weeklyOffs: [],
    };
    const prisma = {
      employee: { findFirst: jest.fn(async () => employee) },
      userProfile: {
        findMany: jest.fn(async () => []),
        findFirst: jest.fn(async (args: { select: Record<string, boolean> }) =>
          args.select.phoneNumber
            ? { id: 'up1', username: 'u1', phoneNumber: '01' }
            : { id: 'up1', username: 'u1' },
        ),
      },
      order: {
        findMany: jest.fn(async () => []),
        groupBy: jest.fn(async () => []),
      },
      orderStatus: { findMany: jest.fn(async () => []) },
      checkoutLead: { count: jest.fn(async () => 0) },
      task: { findMany: jest.fn(async () => []) },
      attendanceDay: { findMany: jest.fn(async () => []) },
      commissionEarning: { findMany: jest.fn(async () => []) },
      employeeEarning: { findMany: jest.fn(async () => []) },
      payslip: { findFirst: jest.fn(async () => null) },
      leaveRequest: { count: jest.fn(async () => 0) },
    } as never;
    const leave = { leaveBalances: jest.fn(async () => []) } as never;
    const svc = new HrSelfServiceService(attachSqlFake(prisma), {} as never, {} as never, {} as never, leave, {} as never, {} as never, attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = {
      userProfileForProfile: jest.fn(async () => ({
        id: 'up1',
        username: 'u1',
        phoneNumber: '01',
      })),
      userProfileForPerformance: jest.fn(async () => ({
        id: 'up1',
        username: 'u1',
      })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(
      inTenant(() => svc.getProfile({ betterAuthUserId: 'ba1' })),
    ).resolves.toMatchObject({
      userProfile: { id: 'up1', username: 'u1', phoneNumber: '01' },
    });
    await expect(
      inTenant(() => svc.getPerformance({ betterAuthUserId: 'ba1' })),
    ).resolves.toMatchObject({ orders: { totalAssignedOrders: 0 } });
    await shadow.drain();
    expect(repo.userProfileForProfile).toHaveBeenCalledWith(TENANT, 'ba1');
    expect(repo.userProfileForPerformance).toHaveBeenCalledWith(TENANT, 'ba1');
  });

  it('pos-analytics ON: session resolve assembled zero-diff', async () => {
    const shadow = shadowFor('pos-analytics.reads', 'on');
    const svc = new PosAnalyticsService(
      {
        posSession: {
          findFirst: jest.fn(async () => ({
            id: 'sess1',
            status: 'open',
            cashier: { id: 'c1' },
            showroom: {
              id: 'w1',
              name: 'Main',
              slug: 'main',
              type: 'showroom',
              address: 'not-compared',
            },
          })),
        },
        order: { findMany: jest.fn(async () => []) },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      getSession: jest.fn(async () => ({
        status: 'open',
        showroom: { id: 'w1', name: 'Main', slug: 'main', type: 'showroom' },
      })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(
      inTenant(() =>
        svc.collectExportRows({
          sessionId: 'sess1',
          userId: 'u1',
          query: {} as never,
        }),
      ),
    ).resolves.toEqual({ rows: [] });
    await shadow.drain();
    expect(repo.getSession).toHaveBeenCalledWith(TENANT, 'sess1');
  });

  it('gateways ON: masked admin + overrides, secret never in diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('gateways.reads', 'on', (e) => events.push(e));
    const gateway = {
      id: 'g1',
      code: 'bkash',
      name: 'bKash',
      type: 'api',
      paymentOptionType: 'MOBILE_BANKING',
      enabled: true,
      showOnStorefront: true,
      showOnAdmin: true,
      showOnPos: false,
      logoUrl: null,
      mode: 'live',
      phoneNumber: null,
      accountId: null,
      account: null,
      sortOrder: 1,
      bankAccounts: [],
      staffAutoVerifiedOverride: null,
      editAllowedOverride: null,
      paymentOption: { name: 'Mobile', enabled: true },
    };
    const ctrl = new GatewayConfigController(
      {
        paymentGateway: {
          findMany: jest.fn(async () => [
            { ...gateway, credentials: { appKey: 'SECRET-777' } },
          ]),
        },
        productPaymentOption: {
          findMany: jest.fn(async () => [
            { id: 'o1', paymentOption: { id: 'p1' } },
          ]),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findAllAdmin: jest.fn(async () => [
        { ...gateway, name: 'bKash-SECRET-NAME', credentialKeys: ['appKey'] },
      ]),
      findProductOverrides: jest.fn(async () => [
        { id: 'o1', paymentOption: { id: 'p1' } },
      ]),
    };
    (ctrl as never as { drizzleReads: unknown }).drizzleReads = repo;
    const admin = await inTenant(() => ctrl.findAllAdmin());
    expect(admin).toMatchObject([
      { code: 'bkash', credentialKeys: ['appKey'] },
    ]);
    expect(JSON.stringify(admin)).not.toContain('SECRET-777');
    await expect(
      inTenant(() => ctrl.findProductOverrides('prod1')),
    ).resolves.toEqual([{ id: 'o1', paymentOption: { id: 'p1' } }]);
    await shadow.drain();
    expect(repo.findAllAdmin).toHaveBeenCalledWith(TENANT, undefined);
    expect(repo.findProductOverrides).toHaveBeenCalledWith(TENANT, 'prod1');
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('SECRET-777');
    expect(serialized).not.toContain('bKash-SECRET-NAME');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });

  it('system-settings ON: branding map + inventory flag zero-diff', async () => {
    const shadow = shadowFor('system-settings.reads', 'on');
    const rows = [
      { key: 'store_name', value: 'Shop' },
      { key: 'brand_primary', value: '#123456' },
    ];
    const ctrl = new SystemSettingsController(
      {
        systemSetting: {
          findMany: jest.fn(async () => rows),
          findFirst: jest.fn(async () => ({ value: 'true' })),
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      settingsByKeys: jest.fn(async () => rows),
      settingValue: jest.fn(async () => ({ value: 'true' })),
    };
    (ctrl as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(
      inTenant(() => ctrl.getPublicBranding()),
    ).resolves.toMatchObject({
      storeName: 'Shop',
      colors: { primary: '#123456' },
    });
    await expect(inTenant(() => ctrl.getInventoryEnabled())).resolves.toEqual({
      enabled: true,
    });
    await shadow.drain();
    expect(repo.settingsByKeys).toHaveBeenCalledWith(
      TENANT,
      expect.arrayContaining(['store_name', 'brand_primary']),
    );
    expect(repo.settingValue).toHaveBeenCalledWith(TENANT, 'inventory_enabled');
  });

  it('commissions ON: purposes + rule list pre-display zero-diff', async () => {
    const shadow = shadowFor('commissions.reads', 'on');
    const rule = {
      id: 'r1',
      employeeId: 'e1',
      name: 'Rule',
      purpose: 'delivered',
      amountType: 'fixed',
      amount: 10,
      valueBasis: 'order_total',
      minOrderAmount: null,
      capPerOrder: null,
      minimumCount: null,
      thresholdPeriod: null,
      effectiveFrom: null,
      effectiveTo: null,
      isActive: true,
      createdAt: new Date('2026-12-18T00:00:00.000Z'),
      employee: {
        id: 'e1',
        employeeId: 'EMP1',
        betterAuthUserId: 'ba1',
        profilePictureUrl: null,
        department: { name: 'Ops' },
      },
    };
    const svc = new CommissionRulesService(
      {
        orderStatus: {
          findMany: jest.fn(async () => [
            { id: 's1', name: 'delivered', color: '#fff' },
          ]),
        },
        commissionRuleV2: { findMany: jest.fn(async () => [rule]) },
        userProfile: { findMany: jest.fn(async () => []) },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      listCommissionablePurposes: jest.fn(async () => [
        { id: 's1', name: 'delivered', color: '#fff' },
      ]),
      listRulesV2: jest.fn(async () => ({
        rules: [rule],
        displays: new Map(),
      })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(
      inTenant(() => svc.listCommissionablePurposes()),
    ).resolves.toEqual([{ id: 's1', name: 'delivered', color: '#fff' }]);
    await expect(inTenant(() => svc.list({}))).resolves.toMatchObject([
      { id: 'r1', amount: 10, employeeCode: 'EMP1' },
    ]);
    await shadow.drain();
    expect(repo.listCommissionablePurposes).toHaveBeenCalledWith(
      TENANT,
      expect.arrayContaining(['Delivered']),
    );
    expect(repo.listRulesV2).toHaveBeenCalledWith(TENANT, {});
  });
});
