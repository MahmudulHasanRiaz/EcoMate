import { installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { ShiftService } from '../../../hr-shifts/hr-shifts.service';
import { FeedService } from '../../../feed/feed.service';
import { CourierManagerController } from '../../../courier-manager/courier-manager.controller';
import { HrLeaveService } from '../../../hr-leave/hr-leave.service';
import { HrAttendanceService } from '../../../hr-attendance/hr-attendance.service';
import { SystemSettingsController } from '../../../system-settings/system-settings.controller';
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
 * Packet57-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * presence/gate/balances pure reads hr-shifts.preset-assignment-
 * gate/feed.create-config-presence/courier-manager.webhook-
 * status-presence/hr-leave.balances-calendar/hr-attendance.
 * day-state/system-settings.secret-presence get companions
 * (128 total / 384 env names) and shadowReadOrNull wiring at
 * primary read sites only, comparing secret-free projections
 * (name+isActive, hasSecureToken/hasSecret presence booleans,
 * balances rows, day+sessions row, masked SMTP map; Prisma legs
 * projected/redacted before compare so stored token/secret
 * values are never compared). Write/secret legs are never
 * shadowed/dual-executed: rotation/assignment writes, feed
 * config create + token write, courier credential writes/
 * reveal/generate-secret, leave decisions, attendance punches/
 * adjust, secret setting values + writes. settings.reads stays
 * deferred (write-in-read). The +18 env names are appended
 * empty/OFF to all 4 surfaces in this batch (384 each). Diffs
 * hashed, raw values never logged; kill-switch wins; no tenant
 * never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'hr-shifts.preset-assignment-gate',
  'feed.create-config-presence',
  'courier-manager.webhook-status-presence',
  'hr-leave.balances-calendar',
  'hr-attendance.day-state',
  'system-settings.secret-presence',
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

describe('packet57-G companions (OFF, +18 appended all surfaces)', () => {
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
    // Write/secret legs of this tranche + deferred settings.
    for (const key of [
      'hr-shifts.writes',
      'feed.writes',
      'courier-manager.writes',
      'hr-leave.writes',
      'hr-attendance.writes',
      'system-settings.writes',
      'system-settings.secret-write',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 384 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_PRESET_ASSIGNMENT_GATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_PRESET_ASSIGNMENT_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_PRESET_ASSIGNMENT_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_CREATE_CONFIG_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_CREATE_CONFIG_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_FEED_CREATE_CONFIG_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_WEBHOOK_STATUS_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_WEBHOOK_STATUS_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_WEBHOOK_STATUS_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_BALANCES_CALENDAR',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_BALANCES_CALENDAR_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_BALANCES_CALENDAR_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_DAY_STATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_DAY_STATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_DAY_STATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_SECRET_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_SECRET_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_SECRET_PRESENCE_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(366, 384)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(366, 384)) {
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

describe('packet57-G service wiring (Prisma live truth)', () => {
  it('hr-shifts preset gate OFF/killed/no-tenant: repo never called; ON zero-diff', async () => {
    const make = (shadow: ShadowCompareService) => {
      const svc = new ShiftService(
        {
          shiftPreset: {
            findFirst: jest.fn(async () => ({
              id: 'p1',
              name: 'Morning',
              isActive: true,
            })),
          },
        } as never,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = {
        findPresetGate: jest.fn(async () => ({
          name: 'Morning',
          isActive: true,
        })),
      };
      (svc as never as { presetAssignmentGateRepo: unknown }).presetAssignmentGateRepo =
        repo;
      const ensure = (
        svc as never as {
          ensureAssignablePreset: (
            id: string,
          ) => Promise<{ name: string; isActive: boolean }>;
        }
      ).ensureAssignablePreset.bind(svc);
      return { ensure, repo };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('hr-shifts.preset-assignment-gate', mode);
      const { ensure, repo } = make(shadow);
      await expect(inTenant(() => ensure('p1'))).resolves.toEqual({
        name: 'Morning',
        isActive: true,
      });
      await shadow.drain();
      expect(repo.findPresetGate).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('hr-shifts.preset-assignment-gate', 'on');
    const noTenant = make(shadowNoTenant);
    await noTenant.ensure('p1');
    await shadowNoTenant.drain();
    expect(noTenant.repo.findPresetGate).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('hr-shifts.preset-assignment-gate', 'on', (e) =>
      events.push(e),
    );
    const { ensure, repo } = make(shadow);
    await expect(inTenant(() => ensure('p1'))).resolves.toEqual({
      name: 'Morning',
      isActive: true,
    });
    await shadow.drain();
    expect(repo.findPresetGate).toHaveBeenCalledWith(TENANT, 'p1');
    expect(events).toHaveLength(0);
  });

  it('feed create-config presence ON: presence shape zero-diff, create Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('feed.create-config-presence', 'on', (e) =>
      events.push(e),
    );
    const create = jest.fn(async () => ({ id: 'f1' }));
    const svc = new FeedService(
      {
        productFeedConfig: {
          findFirst: jest.fn(async () => null),
          create,
        },
      } as never,
      { canUse: jest.fn(() => true) } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findConfigExistenceByPlatform: jest.fn(async () => null),
    };
    (svc as never as { drizzleCreateConfigPresence: unknown }).drizzleCreateConfigPresence =
      repo;
    await inTenant(() => svc.createConfig({ platform: 'meta' }));
    await shadow.drain();
    expect(repo.findConfigExistenceByPlatform).toHaveBeenCalledWith(
      TENANT,
      'meta',
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('courier webhook-status presence ON: presence shape zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('courier-manager.webhook-status-presence', 'on', (e) =>
      events.push(e),
    );
    const ctrl = new CourierManagerController(
      undefined as never,
      undefined as never,
      {
        courierCredentials: {
          findMany: jest.fn(async () => [
            { courier: 'steadfast', webhookSecret: 'stored-never-compared' },
          ]),
        },
      } as never,
      undefined as never,
      undefined as never,
      undefined,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      webhookSecretPresence: jest.fn(async () => [
        { courier: 'steadfast', hasSecret: true },
      ]),
    };
    (ctrl as never as { drizzleWebhookStatusPresenceRepo: unknown }).drizzleWebhookStatusPresenceRepo =
      repo;
    const status = await inTenant(() => ctrl.getWebhookStatus());
    expect(status.steadfast.configured).toBe(true);
    expect(status.pathao.configured).toBe(false);
    await shadow.drain();
    expect(repo.webhookSecretPresence).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(0);
  });

  it('hr-leave balances-calendar ON: balances rows zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('hr-leave.balances-calendar', 'on', (e) =>
      events.push(e),
    );
    const svc = new HrLeaveService(
      {
        employee: { findFirst: jest.fn(async () => ({ id: 'e1' })) },
        leaveType: {
          findMany: jest.fn(async () => [
            { id: 't1', name: 'Casual', isPaid: true, daysPerYear: 10 },
          ]),
        },
        leaveRequest: {
          aggregate: jest.fn(async () => ({ _sum: { days: 2 } })),
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const row = {
      typeId: 't1',
      typeName: 'Casual',
      isPaid: true,
      entitlement: 10,
      used: 2,
      remaining: 8,
    };
    const repo = { leaveBalances: jest.fn(async () => [row]) };
    (svc as never as { balancesCalendarRepo: unknown }).balancesCalendarRepo =
      repo;
    await expect(inTenant(() => svc.leaveBalances('e1'))).resolves.toEqual([
      row,
    ]);
    await shadow.drain();
    expect(repo.leaveBalances).toHaveBeenCalledWith(
      TENANT,
      'e1',
      expect.any(Date),
      expect.any(Date),
    );
    expect(events).toHaveLength(0);
  });

  it('hr-attendance day-state ON: day row zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('hr-attendance.day-state', 'on', (e) =>
      events.push(e),
    );
    const svc = new HrAttendanceService(
      {
        employee: {
          findFirst: jest.fn(async () => ({
            id: 'e1',
            attendanceMethod: 'APP',
          })),
        },
        attendanceSettings: {
          findFirst: jest.fn(async () => ({ id: 'global', mode: 'BOTH' })),
        },
        attendanceDay: { findFirst: jest.fn(async () => null) },
      } as never,
      { resolveFor: jest.fn(async () => null) } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = { dayState: jest.fn(async () => null) };
    (svc as never as { dayStateRepo: unknown }).dayStateRepo = repo;
    const state = await inTenant(() => svc.getDayState('e1', '2026-12-18'));
    expect(state.state).toBe('none');
    await shadow.drain();
    expect(repo.dayState).toHaveBeenCalledWith(
      TENANT,
      'e1',
      expect.any(Date),
    );
    expect(events).toHaveLength(0);
  });

  it('system-settings secret-presence ON: masked SMTP map zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('system-settings.secret-presence', 'on', (e) =>
      events.push(e),
    );
    const ctrl = new SystemSettingsController(
      {
        systemSetting: {
          findMany: jest.fn(async () => [
            { key: 'smtp_host', value: 'smtp.example.com' },
            { key: 'smtp_pass', value: 'stored-never-compared' },
          ]),
        },
      } as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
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
      smtpSettingsPresence: jest.fn(async () => ({
        smtp_host: 'smtp.example.com',
        smtp_pass: '********',
      })),
    };
    (ctrl as never as { drizzleSecretPresenceRepo: unknown }).drizzleSecretPresenceRepo =
      repo;
    await expect(inTenant(() => ctrl.getSmtpSettings())).resolves.toEqual({
      smtp_host: 'smtp.example.com',
      smtp_pass: '********',
    });
    await shadow.drain();
    expect(repo.smtpSettingsPresence).toHaveBeenCalledWith(
      TENANT,
      expect.arrayContaining(['smtp_host', 'smtp_pass']),
    );
    expect(events).toHaveLength(0);
  });
});
