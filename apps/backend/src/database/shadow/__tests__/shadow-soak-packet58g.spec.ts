import { installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { HrScheduleService } from '../../../hr-schedule/hr-schedule.service';
import { GatewayConfigController } from '../../../gateways/gateway-config.controller';
import { ShiftService } from '../../../hr-shifts/hr-shifts.service';
import { InboxChannelsService } from '../../../inbox/inbox-channels.service';
import { AttendanceDevicesService } from '../../../attendance-devices/attendance-devices.service';
import { HrAttendanceService } from '../../../hr-attendance/hr-attendance.service';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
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
 * Packet58-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * presence/gate/report pure reads hr-schedule.employee-
 * existence/gateways.bank-gateway-presence/hr-shifts.rotation-
 * resolution/inbox.disconnect-presence/attendance-devices.
 * device-existence-presence/hr-attendance.report get
 * companions (134 total / 402 env names) and shadowReadOrNull
 * wiring at primary read sites only, comparing secret-free
 * projections (id-only, hasCredentials/hasAccessToken/
 * hasRefreshToken presence booleans, rotation rows, report
 * rollup; Prisma legs projected/redacted before compare so
 * stored credential/token values are never compared).
 * Write/secret legs are never shadowed/dual-executed:
 * schedule/history writes, bank-account/credential writes,
 * rotation/assignment writes, disconnect token-nulling/
 * release/audit, device mapping/ingest writes, attendance
 * punches/adjust. Money/stock writes stay readback-only,
 * never dual-executed. settings.reads stays deferred
 * (write-in-read). The +18 env names are appended empty/OFF
 * to all 4 surfaces in this batch (402 each). Diffs hashed,
 * raw values never logged; kill-switch wins; no tenant never
 * shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'hr-schedule.employee-existence',
  'gateways.bank-gateway-presence',
  'hr-shifts.rotation-resolution',
  'inbox.disconnect-presence',
  'attendance-devices.device-existence-presence',
  'hr-attendance.report',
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

describe('packet58-G companions (OFF, +18 appended all surfaces)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G;;
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator;;
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/secret/money/stock legs of this tranche + deferred.
    for (const key of [
      'hr-schedule.writes',
      'gateways.writes',
      'hr-shifts.writes',
      'inbox.writes',
      'attendance-devices.crud',
      'hr-attendance.writes',
      'orders.create',
      'stock.managed-operate',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 456 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_HR_SCHEDULE_EMPLOYEE_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_HR_SCHEDULE_EMPLOYEE_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SCHEDULE_EMPLOYEE_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_BANK_GATEWAY_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_BANK_GATEWAY_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_BANK_GATEWAY_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_ROTATION_RESOLUTION',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_ROTATION_RESOLUTION_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_ROTATION_RESOLUTION_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_DISCONNECT_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_DISCONNECT_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_DISCONNECT_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_DEVICE_EXISTENCE_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_DEVICE_EXISTENCE_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_DEVICE_EXISTENCE_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_REPORT',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_REPORT_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_REPORT_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(384, 402)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(384, 402)) {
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
      for (const name of tranche) {
        expect(distinct.has(name)).toBe(true);
      }
    }
  });
});

describe('packet58-G service wiring (Prisma live truth)', () => {
  it('hr-schedule existence OFF/killed/no-tenant: repo never called; ON zero-diff', async () => {
    const make = (shadow: ShadowCompareService) => {
      const svc = new HrScheduleService(
        {
          employee: {
            findFirst: jest.fn(async () => ({ id: 'e1' })),
          },
        } as never,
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
          ensureEmployee: (id: string) => Promise<{ id: string }>;
        }
      ).ensureEmployee.bind(svc);
      return { ensure, repo };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('hr-schedule.employee-existence', mode);
      const { ensure, repo } = make(shadow);
      await expect(inTenant(() => ensure('e1'))).resolves.toEqual({
        id: 'e1',
      });
      await shadow.drain();
      expect(repo.findEmployeeId).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('hr-schedule.employee-existence', 'on');
    const noTenant = make(shadowNoTenant);
    await noTenant.ensure('e1');
    await shadowNoTenant.drain();
    expect(noTenant.repo.findEmployeeId).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('hr-schedule.employee-existence', 'on', (e) =>
      events.push(e),
    );
    const { ensure, repo } = make(shadow);
    await expect(inTenant(() => ensure('e1'))).resolves.toEqual({ id: 'e1' });
    await shadow.drain();
    expect(repo.findEmployeeId).toHaveBeenCalledWith(TENANT, 'e1');
    expect(events).toHaveLength(0);
  });

  it('gateways bank presence ON: presence shape zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('gateways.bank-gateway-presence', 'on', (e) =>
      events.push(e),
    );
    const ctrl = new GatewayConfigController(
      {
        paymentGateway: {
          findFirst: jest.fn(async () => ({
            id: 'g1',
            code: 'bank',
            credentials: { secret: 'stored-never-compared' },
          })),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findBankGatewayExistence: jest.fn(async () => ({
        id: 'g1',
        code: 'bank',
        hasCredentials: true,
      })),
    };
    (ctrl as never as { drizzleBankGatewayPresence: unknown }).drizzleBankGatewayPresence =
      repo;
    const requireBank = (
      ctrl as never as {
        requireBankGateway: () => Promise<{ id: string }>;
      }
    ).requireBankGateway.bind(ctrl);
    await expect(inTenant(() => requireBank())).resolves.toEqual({
      id: 'g1',
      code: 'bank',
      hasCredentials: true,
    });
    await shadow.drain();
    expect(repo.findBankGatewayExistence).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(0);
  });

  it('hr-shifts rotation ON: rotation rows zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('hr-shifts.rotation-resolution', 'on', (e) =>
      events.push(e),
    );
    const svc = new ShiftService(
      {
        employee: { findFirst: jest.fn(async () => ({ id: 'e1' })) },
        shiftAssignment: {
          findMany: jest.fn(async () => [
            {
              dayOfWeek: 1,
              shiftPreset: { id: 'p1', name: 'Morning', code: 'M' },
            },
          ]),
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      getRotation: jest.fn(async () => [
        { dayOfWeek: 1, shift: { id: 'p1', name: 'Morning', code: 'M' } },
      ]),
    };
    (svc as never as { rotationResolutionRepo: unknown }).rotationResolutionRepo =
      repo;
    await expect(inTenant(() => svc.getRotation('e1'))).resolves.toEqual({
      employeeId: 'e1',
      rotation: [
        { dayOfWeek: 1, shift: { id: 'p1', name: 'Morning', code: 'M' } },
      ],
    });
    await shadow.drain();
    expect(repo.getRotation).toHaveBeenCalledWith(TENANT, 'e1');
    expect(events).toHaveLength(0);
  });

  it('inbox disconnect presence ON: presence shape zero-diff, update Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('inbox.disconnect-presence', 'on', (e) =>
      events.push(e),
    );
    const update = jest.fn(async () => ({}));
    const svc = new InboxChannelsService(
      {
        inboxChannelConnection: {
          findFirst: jest.fn(async () => ({
            id: 'c1',
            channel: 'MESSENGER',
            externalAccountId: 'ext1',
            accessTokenEnc: 'stored-never-compared',
            refreshTokenEnc: null,
          })),
          update,
        },
      } as never,
      { releaseBinding: jest.fn(async () => {}) } as never,
      undefined as never,
      { publish: jest.fn() } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    (svc as never as { audit: unknown }).audit = jest.fn(async () => {});
    const repo = {
      findConnectionExistence: jest.fn(async () => ({
        id: 'c1',
        channel: 'MESSENGER',
        externalAccountId: 'ext1',
        hasAccessToken: true,
        hasRefreshToken: false,
      })),
    };
    (svc as never as { drizzleDisconnectPresenceRepo: unknown }).drizzleDisconnectPresenceRepo =
      repo;
    await expect(inTenant(() => svc.disconnect('c1'))).resolves.toEqual({
      disconnected: true,
      connectionId: 'c1',
    });
    await shadow.drain();
    expect(repo.findConnectionExistence).toHaveBeenCalledWith(TENANT, 'c1');
    expect(update).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('attendance-devices existence ON: presence shape zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor(
      'attendance-devices.device-existence-presence',
      'on',
      (e) => events.push(e),
    );
    const svc = new AttendanceDevicesService(
      {
        attendanceDevice: {
          findFirst: jest.fn(async () => ({
            id: 'd1',
            credentialsEncrypted: 'stored-never-compared',
          })),
        },
      } as never,
      undefined as never,
      undefined as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findDeviceExistence: jest.fn(async () => ({
        id: 'd1',
        hasCredentials: true,
      })),
    };
    (svc as never as { drizzleExistencePresence: unknown }).drizzleExistencePresence =
      repo;
    const gate = (
      svc as never as {
        requireDeviceGate: (
          id: string,
        ) => Promise<{ id: string; hasCredentials: boolean }>;
      }
    ).requireDeviceGate.bind(svc);
    await expect(inTenant(() => gate('d1'))).resolves.toEqual({
      id: 'd1',
      hasCredentials: true,
    });
    await shadow.drain();
    expect(repo.findDeviceExistence).toHaveBeenCalledWith(TENANT, 'd1');
    expect(events).toHaveLength(0);
  });

  it('hr-attendance report ON: report rollup zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('hr-attendance.report', 'on', (e) =>
      events.push(e),
    );
    const svc = new HrAttendanceService(
      {
        employee: { findFirst: jest.fn(async () => ({ id: 'e1' })) },
        attendanceDay: { findMany: jest.fn(async () => []) },
        leaveRequest: { findMany: jest.fn(async () => []) },
        weeklyOff: { findMany: jest.fn(async () => []) },
      } as never,
      undefined as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      reportData: jest.fn(
        async (
          _tenantId: string,
          _employeeId: string,
          range: () => { fromDate: Date; toDate: Date },
        ) => {
          range();
          return { days: [], leaves: [], weeklyOffs: [] };
        },
      ),
    };
    (svc as never as { reportRepo: unknown }).reportRepo = repo;
    const report = await inTenant(() =>
      svc.report('e1', '2026-12-01', '2026-12-31'),
    );
    expect(report.employeeId).toBe('e1');
    await shadow.drain();
    expect(repo.reportData).toHaveBeenCalledWith(
      TENANT,
      'e1',
      expect.any(Function),
    );
    expect(events).toHaveLength(0);
  });
});
