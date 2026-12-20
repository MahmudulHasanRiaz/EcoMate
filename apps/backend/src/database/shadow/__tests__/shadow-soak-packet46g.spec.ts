import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { EmployeesService } from '../../../employees/employees.service';
import { ActivityLogsService } from '../../../activity-logs/activity-logs.service';
import { HrLeaveService } from '../../../hr-leave/hr-leave.service';
import { ShiftService } from '../../../hr-shifts/hr-shifts.service';
import { HrAttendanceService } from '../../../hr-attendance/hr-attendance.service';
import { JobApplicationsService } from '../../../job-applications/job-applications.service';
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
 * Packet46-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * HR/admin pure reads employees/activity-logs/hr-leave/hr-shifts/
 * hr-attendance/job-applications get companions (62 total / 186
 * env names) and shadowReadOrNull wiring at primary read sites
 * only, comparing pre-identity/name assembled shapes. Money/
 * stock/write legs are never shadowed/dual-executed: salary/bank,
 * activity record/flush/prune, leave decisions, rotation writes,
 * attendance punches/adjust, application apply/update/CV.
 * The +18 env names are NOT yet on shared surfaces — coordinator
 * appends them empty/OFF (compose/.env.example x2/portainer);
 * surfaces still carry the first 168 and nothing is =true.
 * Diffs hashed, raw values never logged; kill-switch wins; no
 * tenant context never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'employees.reads',
  'activity-logs.reads',
  'hr-leave.reads',
  'hr-shifts.reads',
  'hr-attendance.reads',
  'job-applications.reads',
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

describe('packet46-G companions + surfaces (coordinator append pending)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G // +6 packet51-G // +6 packet47-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces // +18 packet53-G, surfaces pending coordinator // +18 packet51-G, surfaces pending coordinator // +18 packet47-G
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money legs of this tranche have no dual-read companion.
    for (const key of [
      'employees.writes',
      'activity-logs.writes',
      'hr-leave.writes',
      'hr-shifts.writes',
      'hr-attendance.writes',
      'job-applications.writes',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
  });

  it('first 204 OFF verbatim on surfaces (47G append landed); none =true', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 204).join('\n'),
    );
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 204).join('\n'),
      );
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; label?: string }>;
    };
    for (const entry of renderPortainerCompanions().slice(0, 186)) {
      // 47G portainer append {name,value}, present empty
      expect(stack.env.find((e) => e.name === entry.name)).toEqual(entry);
      expect(entry.default).toBe('');
    }
    // Coordinator append list: exactly these 18, all empty/OFF.
    const pending = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(pending).toHaveLength(18);
    expect(allShadowCompanionEnvNames().slice(168, 186)).toEqual(pending);
    for (const entry of renderPortainerCompanions().slice(168, 186)) {
      expect(entry.default).toBe('');
    }
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_(EMPLOYEES|ACTIVITY_LOGS|HR_LEAVE|HR_SHIFTS|HR_ATTENDANCE|JOB_APPLICATIONS)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet46-G service wiring (Prisma live truth)', () => {
  it('employees OFF/killed/no-tenant: repo never called; ON: compared', async () => {
    const prisma = {
      employee: {
        findMany: jest.fn(async () => []),
        count: jest.fn(async () => 0),
      },
    } as never;
    const assembled = {
      data: [],
      meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    };

    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('employees.reads', mode);
      const svc = new EmployeesService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { findAll: jest.fn(async () => assembled) };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      await expect(inTenant(() => svc.findAll())).resolves.toEqual(assembled);
      await shadow.drain();
      expect(repo.findAll).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }

    const shadowOn = shadowFor('employees.reads', 'on');
    const svcPublic = new EmployeesService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = { findAll: jest.fn(async () => assembled) };
    (svcPublic as never as { drizzleReads: unknown }).drizzleReads = repoPublic;
    await expect(svcPublic.findAll()).resolves.toEqual(assembled);
    await shadowOn.drain();
    expect(repoPublic.findAll).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('employees.reads', 'on', (e) => events.push(e));
    const svc = new EmployeesService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = { findAll: jest.fn(async () => assembled) };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.findAll())).resolves.toEqual(assembled);
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledWith(TENANT, {
      page: 1,
      perPage: 20,
    });
    expect(events).toHaveLength(0);
  });

  it('activity-logs/hr-leave ON: repo compared zero-diff', async () => {
    const items = [{ id: 'a1', summary: 'updated product' }];
    const assembled = {
      items,
      total: 1,
      page: 1,
      perPage: 25,
      totalPages: 1,
    };
    const shadow = shadowFor('activity-logs.reads', 'on');
    const svc = new ActivityLogsService(
      {
        adminActivityLog: {
          count: jest.fn(async () => 1),
          findMany: jest.fn(async () => items),
          createMany: jest.fn(async () => ({ count: 0 })),
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      list: jest.fn(async () => assembled),
      insertBatch: jest.fn(async () => undefined),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.list({}))).resolves.toEqual(assembled);
    await shadow.drain();
    expect(repo.list).toHaveBeenCalledWith(TENANT, {}, 1, 25);
    expect(repo.insertBatch).not.toHaveBeenCalled();
    await svc.onModuleDestroy();

    const typeRows = [{ id: 'lt1', code: 'ANNUAL' }];
    const leaveShadow = shadowFor('hr-leave.reads', 'on');
    const leave = new HrLeaveService(
      {
        leaveType: { findMany: jest.fn(async () => typeRows) },
      } as never,
      undefined,
      flagsOff(),
      leaveShadow,
    );
    const leaveRepo = { listTypes: jest.fn(async () => typeRows) };
    (leave as never as { drizzleReads: unknown }).drizzleReads = leaveRepo;
    await expect(inTenant(() => leave.listTypes())).resolves.toBe(typeRows);
    await leaveShadow.drain();
    expect(leaveRepo.listTypes).toHaveBeenCalledWith(TENANT, undefined);
  });

  it('hr-shifts ON: hashed diff only, raw names never logged', async () => {
    const preset = { id: 'sp1', name: 'SECRET-SHIFT', assignments: [] };
    const events: unknown[] = [];
    const shadow = shadowFor('hr-shifts.reads', 'on', (e) => events.push(e));
    const svc = new ShiftService(
      {
        shiftPreset: { findFirst: jest.fn(async () => preset) },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      getPreset: jest.fn(async () => ({ ...preset, name: 'OTHER-SHIFT' })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.getPreset('sp1'))).resolves.toBe(preset);
    await shadow.drain();
    expect(repo.getPreset).toHaveBeenCalledWith(TENANT, 'sp1');
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('SECRET-SHIFT');
    expect(serialized).not.toContain('OTHER-SHIFT');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });

  it('hr-attendance/job-applications ON: repo compared; writes untouched', async () => {
    const assembled = {
      data: [],
      meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    };
    const shadow = shadowFor('hr-attendance.reads', 'on');
    const svc = new HrAttendanceService(
      {
        attendanceDay: {
          findMany: jest.fn(async () => []),
          count: jest.fn(async () => 0),
        },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = { findAll: jest.fn(async () => assembled) };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.findAll())).resolves.toEqual(assembled);
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledWith(
      TENANT,
      1,
      20,
      expect.objectContaining({ employeeId: undefined }),
    );

    const appRows = [{ id: 'ja1', status: 'NEW' }];
    const appAssembled = {
      data: appRows,
      meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
    };
    const appShadow = shadowFor('job-applications.reads', 'on');
    const storage = { delete: jest.fn(async () => undefined) };
    const apps = new JobApplicationsService(
      {
        jobApplication: {
          findMany: jest.fn(async () => appRows),
          count: jest.fn(async () => 1),
        },
      } as never,
      storage as never,
      { canUse: () => true } as never,
      undefined,
      flagsOff(),
      appShadow,
    );
    const appRepo = { listAdmin: jest.fn(async () => appAssembled) };
    (apps as never as { drizzleReads: unknown }).drizzleReads = appRepo;
    await expect(inTenant(() => apps.listAdmin({}))).resolves.toEqual(
      appAssembled,
    );
    await appShadow.drain();
    expect(appRepo.listAdmin).toHaveBeenCalledWith(TENANT, {
      jobId: undefined,
      status: undefined,
      page: 1,
      perPage: 20,
    });
    expect(storage.delete).not.toHaveBeenCalled();
  });
});
