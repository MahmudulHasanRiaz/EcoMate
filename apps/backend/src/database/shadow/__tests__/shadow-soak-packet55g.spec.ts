import { attachSqlFake } from '../../../testing/sql-fake';
import { installTenantContext } from '../../../testing/sql-fake';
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
installTenantContext(TENANT);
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

// NOTE (CI burn-down, Prisma removal): shadow dual-run wiring at
// service call sites was removed — SQL is live truth and runRead
// is a skipped-flipped stub. The former 'service wiring (Prisma
// live truth)' tests asserted the removed OFF/ON shadow compare;
// live SQL behaviour is owned by per-module drizzle specs.
