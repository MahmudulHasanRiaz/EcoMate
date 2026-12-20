import { installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { StorageService } from '../../../storage/storage.service';
import { AttendanceDevicesService } from '../../../attendance-devices/attendance-devices.service';
import { JobPostingsService } from '../../../job-postings/job-postings.service';
import { AuthService } from '../../../auth/auth.service';
import { TrackingSettingsService } from '../../../tracking/tracking-settings.service';
import { CourierSettlementSettingsService } from '../../../courier-settlement/courier-settlement-settings.service';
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
 * Packet60-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * presence/settings/existence pure reads storage.config-
 * presence/attendance-devices.sync-status-presence (device
 * read leg only)/job-postings.department-designation-
 * existence/auth.verify-email-token-presence/tracking.
 * settings-read/courier-settlement.settings (raw setting
 * read leg only) get companions (146 total / 438 env names)
 * and shadowReadOrNull wiring at primary read sites only,
 * comparing secret-free projections (masked config presence,
 * id/host/port/lastSyncAt/hasCredentials, id-only,
 * id/email/hasToken; setting values compared exact with
 * hashed diffs only, raw never logged). Write/money/stock/
 * secret legs are never shadowed/dual-executed: storage
 * config writes + secret value, sync status writes + TCP
 * probe, posting create/update/salary, profile/central/
 * token-consume writes, tracking dispatch, settlement
 * ensure-account create-if-missing + finalize/accounting.
 * Money/stock writes stay readback-only, never
 * dual-executed. settings.reads stays deferred (write-in-
 * read). The +18 env names are appended empty/OFF to all 4
 * surfaces in this batch (438 each). Diffs hashed, raw
 * values never logged; kill-switch wins; no tenant never
 * shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'storage.config-presence',
  'attendance-devices.sync-status-presence',
  'job-postings.department-designation-existence',
  'auth.verify-email-token-presence',
  'tracking.settings-read',
  'courier-settlement.settings',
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

describe('packet60-G companions (OFF, +18 appended all surfaces)', () => {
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
    // Write/money/stock/secret legs of this tranche + deferred.
    for (const key of [
      // packet66-G: storage.external-config now dual-read (masked rows only)
      'job-postings.writes',
      'tracking.dispatcher',
      'courier-settlement.finalize',
      'orders.create',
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
      'DRIZZLE_SHADOW_CLOSURE_STORAGE_CONFIG_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_STORAGE_CONFIG_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STORAGE_CONFIG_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_SYNC_STATUS_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_SYNC_STATUS_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_SYNC_STATUS_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_JOB_POSTINGS_DEPARTMENT_DESIGNATION_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_JOB_POSTINGS_DEPARTMENT_DESIGNATION_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_JOB_POSTINGS_DEPARTMENT_DESIGNATION_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_AUTH_VERIFY_EMAIL_TOKEN_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_AUTH_VERIFY_EMAIL_TOKEN_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_AUTH_VERIFY_EMAIL_TOKEN_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_SETTINGS_READ',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_SETTINGS_READ_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_SETTINGS_READ_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_SETTLEMENT_SETTINGS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_SETTLEMENT_SETTINGS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_SETTLEMENT_SETTINGS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(420, 438)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(420, 438)) {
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

describe('packet60-G service wiring (Prisma live truth)', () => {
  it('storage presence OFF/killed/no-tenant: repo never called; ON zero-diff masked', async () => {
    const make = (shadow: ShadowCompareService) => {
      const svc = new StorageService(
        {
          systemSetting: {
            findMany: jest.fn(async () => [
              { key: 'storage_provider', value: 'local' },
              { key: 'storage_r2_secret_key', value: 'stored-never-compared' },
            ]),
          },
        } as never,
        undefined,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = {
        configPresence: jest.fn(async () => ({
          providerRaw: 'local',
          r2Endpoint: undefined,
          r2AccessKey: undefined,
          r2Bucket: undefined,
          r2PublicUrl: undefined,
          r2SecretKeySet: true,
        })),
      };
      (svc as never as { drizzlePresence: unknown }).drizzlePresence = repo;
      return { svc, repo };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('storage.config-presence', mode);
      const { svc, repo } = make(shadow);
      const view = await inTenant(() => svc.getConfigPresence());
      expect(view.r2SecretKey).toBeUndefined();
      expect(view.r2SecretKeySet).toBe(true);
      await shadow.drain();
      expect(repo.configPresence).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('storage.config-presence', 'on');
    const noTenant = make(shadowNoTenant);
    await noTenant.svc.getConfigPresence();
    await shadowNoTenant.drain();
    expect(noTenant.repo.configPresence).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('storage.config-presence', 'on', (e) =>
      events.push(e),
    );
    const { svc, repo } = make(shadow);
    const view = await inTenant(() => svc.getConfigPresence());
    expect(view.provider).toBe('local');
    await shadow.drain();
    expect(repo.configPresence).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(0);
  });

  it('attendance sync read ON: presence shape zero-diff, status write Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor(
      'attendance-devices.sync-status-presence',
      'on',
      (e) => events.push(e),
    );
    const update = jest.fn(async () => ({}));
    const svc = new AttendanceDevicesService(
      {
        attendanceDevice: {
          findFirst: jest.fn(async () => ({
            id: 'd1',
            host: '127.0.0.1',
            port: 9,
            lastSyncAt: null,
            credentialsEncrypted: 'stored-never-compared',
          })),
          update,
        },
      } as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findDeviceForSync: jest.fn(async () => ({
        id: 'd1',
        host: '127.0.0.1',
        port: 9,
        lastSyncAt: null,
        hasCredentials: true,
      })),
      updateSyncState: jest.fn(async () => null),
    };
    (svc as never as { drizzleSyncStatusPresence: unknown }).drizzleSyncStatusPresence =
      repo;
    (svc as never as { probeTcp: unknown }).probeTcp = jest.fn(async () => {});
    await expect(inTenant(() => svc.testConnection('d1'))).resolves.toEqual({
      syncStatus: 'CONNECTED',
      lastSyncAt: null,
    });
    await shadow.drain();
    expect(repo.findDeviceForSync).toHaveBeenCalledWith(TENANT, 'd1');
    expect(repo.updateSyncState).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('job-postings existence ON: id-only legs zero-diff, short-circuit kept', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor(
      'job-postings.department-designation-existence',
      'on',
      (e) => events.push(e),
    );
    const svc = new JobPostingsService(
      {
        department: { findFirst: jest.fn(async () => ({ id: 'dep1' })) },
        designation: { findFirst: jest.fn(async () => ({ id: 'des1' })) },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findDepartmentId: jest.fn(async () => ({ id: 'dep1' })),
      findDesignationId: jest.fn(async () => ({ id: 'des1' })),
    };
    (svc as never as { departmentDesignationExistenceRepo: unknown }).departmentDesignationExistenceRepo =
      repo;
    const assertGate = (
      svc as never as {
        assertDepartmentAndDesignation: (
          a?: string,
          b?: string,
        ) => Promise<void>;
      }
    ).assertDepartmentAndDesignation.bind(svc);
    await expect(inTenant(() => assertGate('dep1', 'des1'))).resolves.toBeUndefined();
    await shadow.drain();
    expect(repo.findDepartmentId).toHaveBeenCalledWith(TENANT, 'dep1');
    expect(repo.findDesignationId).toHaveBeenCalledWith(TENANT, 'des1');
    expect(events).toHaveLength(0);
  });

  it('auth verify-email ON: presence shape zero-diff, consume Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('auth.verify-email-token-presence', 'on', (e) =>
      events.push(e),
    );
    const consume = jest.fn(async () => ({}));
    const svc = new AuthService(
      {
        verificationToken: {
          findFirst: jest.fn(async () => ({ id: 't1', email: 'a@example.com' })),
          update: consume,
        },
        userProfile: {
          update: jest.fn(async () => ({ id: 'u1', betterAuthUserId: null })),
        },
      } as never,
      {} as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findLiveVerificationToken: jest.fn(async () => ({
        id: 't1',
        email: 'a@example.com',
        hasToken: true,
      })),
    };
    (svc as never as { drizzleVerifyEmailTokenPresence: unknown }).drizzleVerifyEmailTokenPresence =
      repo;
    await expect(inTenant(() => svc.verifyEmail('123456'))).resolves.toEqual({
      message: 'Email verified successfully',
    });
    await shadow.drain();
    expect(repo.findLiveVerificationToken).toHaveBeenCalledWith(
      TENANT,
      expect.any(String),
      expect.any(Date),
    );
    expect(consume).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('tracking settings-read ON: value zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('tracking.settings-read', 'on', (e) =>
      events.push(e),
    );
    const svc = new TrackingSettingsService(
      {
        systemSetting: {
          findFirst: jest.fn(async () => ({ value: 'true' })),
        },
      } as never,
      { get: jest.fn(() => undefined) } as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      settingValue: jest.fn(async () => 'true'),
    };
    (svc as never as { drizzle: unknown }).drizzle = repo;
    await expect(
      inTenant(() => svc.get('tracking_ga4_enabled', null)),
    ).resolves.toBe('true');
    await shadow.drain();
    expect(repo.settingValue).toHaveBeenCalledWith(
      TENANT,
      'tracking_ga4_enabled',
    );
    expect(events).toHaveLength(0);
  });

  it('courier-settlement settings ON: raw value zero-diff, ensure never shadowed', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('courier-settlement.settings', 'on', (e) =>
      events.push(e),
    );
    const query = jest.fn(async () => [{ value: 'true' }]);
    const database = {
      withTenant: jest.fn(
        async (_tenantId: string, fn: (tx: unknown) => Promise<unknown>) =>
          fn({ query }),
      ),
    };
    const svc = new CourierSettlementSettingsService(
      {
        systemSetting: {
          findFirst: jest.fn(async () => ({ value: 'true' })),
        },
      } as never,
      database as never,
      flagsOff(),
      shadow,
    );
    await expect(inTenant(() => svc.isAccountingEnabled())).resolves.toBe(true);
    await shadow.drain();
    expect(database.withTenant).toHaveBeenCalledWith(
      TENANT,
      expect.any(Function),
      expect.anything(),
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });
});
