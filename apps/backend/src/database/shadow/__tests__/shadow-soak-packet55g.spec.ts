import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { ReconciliationFinderService } from '../../../reconciliation/reconciliation-finder.service';
import { SizeChartsService } from '../../../size-charts/size-charts.service';
import { HrAttendanceService } from '../../../hr-attendance/hr-attendance.service';
import { TasksService } from '../../../tasks/tasks.service';
import { EmployeesService } from '../../../employees/employees.service';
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
 * Packet55-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * reconciliation/catalogue/HR/tasks/employees pure reads
 * reconciliation.reads/size-charts.product-resolution/
 * hr-attendance.history/hr-attendance.daily-overview/
 * tasks.reports/employees.employee-existence get companions
 * (116 total / 348 env names) and shadowReadOrNull wiring at
 * primary read sites only, comparing assembled read shapes.
 * Write/money/stock legs are never shadowed/dual-executed:
 * reconciliation apply/fix-all/q8-settle stock writes (the
 * prismaPinned decision pre-read never shadows), size-chart
 * writes, attendance punches/adjust/report, task timer/writes,
 * employee/bank writes. settings.reads stays deferred
 * (write-in-read). +18 env names appended empty/OFF to all 4
 * surfaces in this batch. Diffs hashed, raw values never
 * logged; kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'reconciliation.reads',
  'size-charts.product-resolution',
  'hr-attendance.history',
  'hr-attendance.daily-overview',
  'tasks.reports',
  'employees.employee-existence',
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

describe('packet55-G companions + surfaces (OFF, +18 appended in batch)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/stock legs of this tranche + deferred settings.
    for (const key of [
      'reconciliation.writes',
      'reconciliation.run-claim',
      'size-charts.writes',
      'hr-attendance.writes',
      'tasks.writes',
      'employees.writes',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('all 348 OFF verbatim on surfaces; tranche +18, none =true', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 384).join('\n'),
    ); // packet56-G +18 pending coordinator
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 384).join('\n'),
      ); // packet56-G +18 pending coordinator
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; value?: string }>;
    };
    for (const name of allShadowCompanionEnvNames().slice(0, 384)) { // packet56-G pending coordinator
      const found = stack.env.find((e) => e.name === name);
      expect(found).toBeDefined();
      expect(found?.default ?? found?.value).toBe('');
    }
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_RECONCILIATION_READS',
      'DRIZZLE_SHADOW_CLOSURE_RECONCILIATION_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_RECONCILIATION_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_SIZE_CHARTS_PRODUCT_RESOLUTION',
      'DRIZZLE_SHADOW_CLOSURE_SIZE_CHARTS_PRODUCT_RESOLUTION_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SIZE_CHARTS_PRODUCT_RESOLUTION_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_HISTORY',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_HISTORY_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_HISTORY_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_DAILY_OVERVIEW',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_DAILY_OVERVIEW_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_DAILY_OVERVIEW_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_TASKS_REPORTS',
      'DRIZZLE_SHADOW_CLOSURE_TASKS_REPORTS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_TASKS_REPORTS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_EMPLOYEE_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_EMPLOYEE_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_EMPLOYEE_EXISTENCE_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(330, 348)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(330, 348)) {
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
        /DRIZZLE_SHADOW_CLOSURE_(RECONCILIATION_READS|SIZE_CHARTS_PRODUCT_RESOLUTION|HR_ATTENDANCE_HISTORY|HR_ATTENDANCE_DAILY_OVERVIEW|TASKS_REPORTS|EMPLOYEES_EMPLOYEE_EXISTENCE)[=:] ?true/,
      );
    }
  });
});

const emptyReconPrisma = () =>
  ({
    return: {
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
    managedStockLedger: { findMany: jest.fn(async () => []) },
    physicalInventoryLedger: { findMany: jest.fn(async () => []) },
    costingLot: { findMany: jest.fn(async () => []) },
    order: {
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
    product: {
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
    orderItemComboComponent: { findMany: jest.fn(async () => []) },
    dispatch: { findMany: jest.fn(async () => []) },
    productVariant: { findMany: jest.fn(async () => []) },
    physicalInventory: { findMany: jest.fn(async () => []) },
    physicalReservation: { findMany: jest.fn(async () => []) },
    comboComponentPhysicalReservation: {
      findMany: jest.fn(async () => []),
    },
    orderItem: { findMany: jest.fn(async () => []) },
    costingLotConsumption: { findMany: jest.fn(async () => []) },
  }) as never;

describe('packet55-G service wiring (Prisma live truth)', () => {
  it('reconciliation OFF/killed/no-tenant/pinned: repo never called; ON zero-diff', async () => {
    const makeFinder = (shadow: ShadowCompareService) => {
      const svc = new ReconciliationFinderService(attachSqlFake(emptyReconPrisma()), {
          isInventoryManagementEnabled: jest.fn(async () => true), } as never,
        {
          scanDriftedOrders: jest.fn(async () => []),
          verifyStockIntegrity: jest.fn(async () => ({
            checked: 0,
            pass: 0,
            fail: 0,
            products: [],
            negativeAvailable: [],
          })),
        } as never,
        undefined,
        flagsOff(),
        shadow,, attachSqlFake(emptyReconPrisma()) as never);
      const repo = { receivedReturns: jest.fn(async () => []) };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      return { svc, repo };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('reconciliation.reads', mode);
      const { svc, repo } = makeFinder(shadow);
      await inTenant(() => svc.buildReport());
      await shadow.drain();
      expect(repo.receivedReturns).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('reconciliation.reads', 'on');
    const noTenant = makeFinder(shadowNoTenant);
    await noTenant.svc.buildReport();
    await shadowNoTenant.drain();
    expect(noTenant.repo.receivedReturns).not.toHaveBeenCalled();

    // prismaPinned apply/fix-all pre-read never shadows.
    const shadowPinned = shadowFor('reconciliation.reads', 'on');
    const pinned = makeFinder(shadowPinned);
    await inTenant(() => pinned.svc.buildReport({ prismaPinned: true }));
    await shadowPinned.drain();
    expect(pinned.repo.receivedReturns).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('reconciliation.reads', 'on', (e) =>
      events.push(e),
    );
    const { svc, repo } = makeFinder(shadow);
    await inTenant(() => svc.buildReport());
    await shadow.drain();
    expect(repo.receivedReturns).toHaveBeenCalledWith(
      TENANT,
      expect.arrayContaining(['RECEIVED']),
    );
    expect(events).toHaveLength(0);
  });

  it('size-charts product-resolution ON: resolution shape zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('size-charts.product-resolution', 'on', (e) =>
      events.push(e),
    );
    const chart = { id: 'c1', isActive: true, name: 'Chart' };
    const svc = new SizeChartsService(
      {
        product: {
          findFirst: jest.fn(async () => ({
            sizeChartId: 'c1',
            category: null,
            productCategories: [],
          })),
        },
        sizeChart: { findFirst: jest.fn(async () => chart) },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      resolveByProductSlug: jest.fn(async () => ({
        productFound: true,
        chart,
      })),
    };
    (svc as never as { productResolutionRepo: unknown }).productResolutionRepo =
      repo;
    await expect(
      inTenant(() => svc.findByProductSlug('hoodie')),
    ).resolves.toEqual(chart);
    await shadow.drain();
    expect(repo.resolveByProductSlug).toHaveBeenCalledWith(TENANT, 'hoodie');
    expect(events).toHaveLength(0);
  });

  it('hr-attendance history + daily-overview ON: zero-diff', async () => {
    const rows = [
      {
        id: 'd1',
        employeeId: 'e1',
        date: new Date('2026-12-18T00:00:00.000Z'),
        status: 'PRESENT',
        sessions: [{ id: 's1', checkOutAt: new Date() }],
      },
    ];
    const shadowHistory = shadowFor('hr-attendance.history', 'on');
    const svc = new HrAttendanceService(
      {
        attendanceDay: {
          findMany: jest.fn(async () => rows),
          groupBy: jest.fn(async () => [
            { status: 'PRESENT', _count: { _all: 2 } },
          ]),
          aggregate: jest.fn(async () => ({
            _sum: {
              overtimeMinutes: 5,
              lateMinutes: 1,
              workedMinutes: 400,
              breakMinutes: 30,
            },
          })),
        },
        attendanceSession: {
          findMany: jest.fn(async () => [{ id: 's1', breaks: [] }]),
          count: jest.fn(async () => 1),
        },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      shadowHistory,
    );
    const historyRepo = { history: jest.fn(async () => rows) };
    (svc as never as { historyRepo: unknown }).historyRepo = historyRepo;
    const history = await inTenant(() => svc.history('e1'));
    expect(history[0].missingCheckout).toBe(false);
    await shadowHistory.drain();
    expect(historyRepo.history).toHaveBeenCalledWith(
      TENANT,
      'e1',
      undefined,
      undefined,
    );

    const events: unknown[] = [];
    const shadowOverview = shadowFor('hr-attendance.daily-overview', 'on', (e) =>
      events.push(e),
    );
    (svc as never as { shadow: unknown }).shadow = shadowOverview;
    const overviewRepo = {
      dailyOverview: jest.fn(async () => ({
        total: 2,
        counts: {
          PRESENT: 2,
          ABSENT: 0,
          LATE: 0,
          HALF_DAY: 0,
          ON_LEAVE: 0,
          WEEKLY_OFF: 0,
        },
        currentlyWorking: 1,
        onBreak: 0,
        missingCheckout: 1,
        workedMinutes: 400,
        breakMinutes: 30,
        overtimeMinutes: 5,
        lateMinutes: 1,
      })),
    };
    (svc as never as { dailyOverviewRepo: unknown }).dailyOverviewRepo =
      overviewRepo;
    const overview = await inTenant(() => svc.dailyOverview('2026-12-18'));
    expect(overview.total).toBe(2);
    expect(overview.currentlyWorking).toBe(1);
    await shadowOverview.drain();
    expect(overviewRepo.dailyOverview).toHaveBeenCalledWith(
      TENANT,
      expect.any(Date),
      expect.any(Date),
    );
    expect(events).toHaveLength(0);
  });

  it('tasks.reports ON: time-entries page zero-diff pre-identity', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('tasks.reports', 'on', (e) => events.push(e));
    const entries = [{ id: 'te1', taskId: 't1', employee: null }];
    const svc = new TasksService(
      {
        task: { findFirst: jest.fn(async () => ({ id: 't1' })) },
        taskTimeEntry: {
          findMany: jest.fn(async () => entries),
          count: jest.fn(async () => 1),
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      timeEntriesPage: jest.fn(async () => ({ entries, total: 1 })),
    };
    (svc as never as { drizzleRepo: unknown }).drizzleRepo = repo;
    await expect(inTenant(() => svc.getTimeEntries('t1', 1, 20))).resolves.toEqual(
      {
        data: entries,
        meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
      },
    );
    await shadow.drain();
    expect(repo.timeEntriesPage).toHaveBeenCalledWith(TENANT, 't1', 1, 20);
    expect(events).toHaveLength(0);
  });

  it('employees.employee-existence ON: id-only zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('employees.employee-existence', 'on', (e) =>
      events.push(e),
    );
    const svc = new EmployeesService(
      {
        employee: {
          findFirst: jest.fn(async () => ({ id: 'e1' })),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findEmployeeId: jest.fn(async () => ({ id: 'e1' })),
    };
    (svc as never as { employeeExistenceRepo: unknown }).employeeExistenceRepo =
      repo;
    const ensure = (
      svc as never as {
        ensureEmployeeExists: (id: string) => Promise<{ id: string }>;
      }
    ).ensureEmployeeExists.bind(svc);
    await expect(inTenant(() => ensure('e1'))).resolves.toEqual({ id: 'e1' });
    await shadow.drain();
    expect(repo.findEmployeeId).toHaveBeenCalledWith(TENANT, 'e1');
    expect(events).toHaveLength(0);
  });
});
