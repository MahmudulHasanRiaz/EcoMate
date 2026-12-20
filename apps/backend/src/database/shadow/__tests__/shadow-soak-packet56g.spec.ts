import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { ShiftService } from '../../../hr-shifts/hr-shifts.service';
import { FeedService } from '../../../feed/feed.service';
import { EmployeesService } from '../../../employees/employees.service';
import { HrAttendanceService } from '../../../hr-attendance/hr-attendance.service';
import { GatewayConfigController } from '../../../gateways/gateway-config.controller';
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
 * Packet56-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * presence/gate pure reads hr-shifts.employee-existence/
 * feed.update-config-presence/feed.regenerate-token-presence/
 * employees.attendance-method-gate/hr-attendance.settings-mode/
 * gateways.payment-form-presence get companions (122 total /
 * 366 env names) and shadowReadOrNull wiring at primary read
 * sites only, comparing secret-free projections (id-only,
 * hasSecureToken/pipraPayConfigured presence booleans,
 * mode-only; Prisma legs projected before compare so stored
 * token/credential values are never compared). Write/secret
 * legs are never shadowed/dual-executed: rotation writes,
 * feed config update + token regenerate writes, employee/
 * attendance writes, gateway writes + credential values.
 * settings.reads stays deferred (write-in-read). The +18 env
 * names are reported to the packet56 coordinator to append
 * empty/OFF to all 4 surfaces; surfaces still carry 348 in
 * this batch. Diffs hashed, raw values never logged;
 * kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'hr-shifts.employee-existence',
  'feed.update-config-presence',
  'feed.regenerate-token-presence',
  'employees.attendance-method-gate',
  'hr-attendance.settings-mode',
  'gateways.payment-form-presence',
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

describe('packet56-G companions (OFF, +18 pending coordinator surfaces)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G;
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G;
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/secret legs of this tranche + deferred settings.
    for (const key of [
      'hr-shifts.writes',
      'feed.writes',
      'employees.writes',
      'hr-attendance.writes',
      'gateways.writes',
      'gateways.credential-merge',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 384 after packet57-G append OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_EMPLOYEE_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_EMPLOYEE_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_EMPLOYEE_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_UPDATE_CONFIG_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_UPDATE_CONFIG_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_FEED_UPDATE_CONFIG_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_REGENERATE_TOKEN_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_REGENERATE_TOKEN_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_FEED_REGENERATE_TOKEN_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_ATTENDANCE_METHOD_GATE',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_ATTENDANCE_METHOD_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_ATTENDANCE_METHOD_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_SETTINGS_MODE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_SETTINGS_MODE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_SETTINGS_MODE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PAYMENT_FORM_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PAYMENT_FORM_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PAYMENT_FORM_PRESENCE_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(348, 366)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(348, 366)) {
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
      // Coordinator appended the +18 empty/OFF at integration (packet56).
      // docker-compose also carries shadow trios for 18 .writes
      // closures outside the companion manifest (546 + 54).
      expect(distinct.size).toBe(rel === 'docker-compose.yml' ? 600 : 546);
      for (const name of tranche) {
        expect(distinct.has(name)).toBe(true);
      }
    }
  });
});

describe('packet56-G service wiring (Prisma live truth)', () => {
  it('hr-shifts existence OFF/killed/no-tenant: repo never called; ON zero-diff', async () => {
    const make = (shadow: ShadowCompareService) => {
      const svc = new ShiftService(
        {
          employee: {
            findFirst: jest.fn(async () => ({ id: 'e1' })),
          },
        } as never,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = { findEmployeeId: jest.fn(async () => ({ id: 'e1' })) };
      (
        svc as never as { employeeExistenceRepo: unknown }
      ).employeeExistenceRepo = repo;
      const ensure = (
        svc as never as {
          ensureEmployee: (id: string) => Promise<{ id: string }>;
        }
      ).ensureEmployee.bind(svc);
      return { ensure, repo };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('hr-shifts.employee-existence', mode);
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
    const shadowNoTenant = shadowFor('hr-shifts.employee-existence', 'on');
    const noTenant = make(shadowNoTenant);
    await noTenant.ensure('e1');
    await shadowNoTenant.drain();
    expect(noTenant.repo.findEmployeeId).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('hr-shifts.employee-existence', 'on', (e) =>
      events.push(e),
    );
    const { ensure, repo } = make(shadow);
    await expect(inTenant(() => ensure('e1'))).resolves.toEqual({ id: 'e1' });
    await shadow.drain();
    expect(repo.findEmployeeId).toHaveBeenCalledWith(TENANT, 'e1');
    expect(events).toHaveLength(0);
  });

  it('feed presence gates ON: presence shape zero-diff, writes Prisma once', async () => {
    const makeFeed = (shadow: ShadowCompareService) => {
      const update = jest.fn(async () => ({ id: 'f1' }));
      const svc = new FeedService(
        {
          productFeedConfig: {
            findFirst: jest.fn(async () => ({
              id: 'f1',
              platform: 'meta',
              secureToken: 'stored-secret-never-compared',
            })),
            update,
          },
        } as never,
        { canUse: jest.fn(() => true) } as never,
        undefined,
        flagsOff(),
        shadow,
      );
      const row = { id: 'f1', platform: 'meta', hasSecureToken: true };
      const updateRepo = { findConfigExistence: jest.fn(async () => row) };
      const regenRepo = { findConfigExistence: jest.fn(async () => row) };
      (
        svc as never as { drizzleUpdateConfigPresence: unknown }
      ).drizzleUpdateConfigPresence = updateRepo;
      (
        svc as never as { drizzleRegenerateTokenPresence: unknown }
      ).drizzleRegenerateTokenPresence = regenRepo;
      return { svc, update, updateRepo, regenRepo };
    };

    const events: unknown[] = [];
    const shadowUpdate = shadowFor('feed.update-config-presence', 'on', (e) =>
      events.push(e),
    );
    const a = makeFeed(shadowUpdate);
    await inTenant(() => a.svc.updateConfig('f1', { isActive: true }));
    await shadowUpdate.drain();
    expect(a.updateRepo.findConfigExistence).toHaveBeenCalledWith(TENANT, 'f1');
    expect(a.update).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);

    const shadowRegen = shadowFor('feed.regenerate-token-presence', 'on', (e) =>
      events.push(e),
    );
    const b = makeFeed(shadowRegen);
    await inTenant(() => b.svc.regenerateToken('f1'));
    await shadowRegen.drain();
    expect(b.regenRepo.findConfigExistence).toHaveBeenCalledWith(TENANT, 'f1');
    expect(b.update).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('employees attendance-method-gate ON: mode-only zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('employees.attendance-method-gate', 'on', (e) =>
      events.push(e),
    );
    const svc = new EmployeesService(
      {
        attendanceSettings: {
          findFirst: jest.fn(async () => ({ id: 'global', mode: 'APP' })),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = { findMode: jest.fn(async () => ({ mode: 'APP' })) };
    (
      svc as never as { attendanceMethodGateRepo: unknown }
    ).attendanceMethodGateRepo = repo;
    const validate = (
      svc as never as {
        validateAttendanceMethod: (m: string) => Promise<void>;
      }
    ).validateAttendanceMethod.bind(svc);
    await expect(inTenant(() => validate('APP'))).resolves.toBeUndefined();
    await shadow.drain();
    expect(repo.findMode).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(0);
  });

  it('hr-attendance settings-mode ON: mode-only zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('hr-attendance.settings-mode', 'on', (e) =>
      events.push(e),
    );
    const svc = new HrAttendanceService(
      {
        attendanceSettings: {
          findFirst: jest.fn(async () => ({ id: 'global', mode: 'BOTH' })),
        },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = { findMode: jest.fn(async () => ({ mode: 'BOTH' })) };
    (svc as never as { settingsModeRepo: unknown }).settingsModeRepo = repo;
    await expect(inTenant(() => svc.getSettings())).resolves.toEqual({
      mode: 'BOTH',
    });
    await shadow.drain();
    expect(repo.findMode).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(0);
  });

  it('gateways payment-form-presence ON: presence shape zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('gateways.payment-form-presence', 'on', (e) =>
      events.push(e),
    );
    const prismaRow = {
      id: 'g1',
      code: 'cod',
      name: 'Cash on Delivery',
      type: 'COD',
      paymentOptionType: 'CASH_ON_DELIVERY',
      enabled: true,
      showOnAdmin: true,
      logoUrl: null,
      phoneNumber: null,
      accountId: null,
      credentials: null,
      account: null,
    };
    const ctrl = new GatewayConfigController(attachSqlFake({
        paymentGateway: {
          findMany: jest.fn(async () => [prismaRow]),
        }), } as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,, attachSqlFake({
        paymentGateway: {
          findMany: jest.fn(async () => [prismaRow]),
        }) as never);
    const repoRow = {
      id: 'g1',
      code: 'cod',
      name: 'Cash on Delivery',
      type: 'COD',
      paymentOptionType: 'CASH_ON_DELIVERY',
      enabled: true,
      showOnAdmin: true,
      logoUrl: null,
      phoneNumber: null,
      accountId: null,
      pipraPayConfigured: false,
      account: null,
    };
    const repo = {
      findAllForPaymentForm: jest.fn(async () => [repoRow]),
    };
    (ctrl as never as { drizzlePaymentForm: unknown }).drizzlePaymentForm =
      repo;
    await expect(inTenant(() => ctrl.findAllForPaymentForm())).resolves.toEqual(
      [
        {
          id: 'g1',
          code: 'cod',
          name: 'Cash on Delivery',
          type: 'COD',
          paymentOptionType: 'CASH_ON_DELIVERY',
          enabled: true,
          showOnAdmin: true,
          logoUrl: null,
          phoneNumber: null,
          accountId: null,
          account: null,
        },
      ],
    );
    await shadow.drain();
    expect(repo.findAllForPaymentForm).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(0);
  });
});
