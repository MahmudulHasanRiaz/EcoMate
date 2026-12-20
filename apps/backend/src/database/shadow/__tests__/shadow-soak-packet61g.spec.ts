import { installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { HrLeaveService } from '../../../hr-leave/hr-leave.service';
import { InboxChannelsService } from '../../../inbox/inbox-channels.service';
import { MarketingConnectionsService } from '../../../marketing/marketing-connections.service';
import { PaymentJournalService } from '../../../accounting/payment-journal.service';
import { AttendanceDevicesService } from '../../../attendance-devices/attendance-devices.service';
import { CourierManagerController } from '../../../courier-manager/courier-manager.controller';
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
 * Packet61-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * gate/presence/scan pure reads hr-leave.overlap-gate
 * (existence boolean only)/inbox.link-connection-presence/
 * marketing.connection-secret (platform read leg only)/
 * accounting.backfill-scan (scan rows only)/attendance-
 * devices.credential-presence (existing-probe read leg
 * only)/courier-manager.legacy-credential-secret (masked-
 * list read leg only, no seed insert) get companions
 * (152 total / 456 env names) and shadowReadOrNull wiring
 * at primary read sites only, comparing secret-free
 * projections (existence boolean, id/channel/status/
 * metadata + token presence, platform id/slug, candidate
 * id/amount strings, id/hasCredentials, masked
 * fieldsPresent list). Write/money/stock/secret legs are
 * never shadowed/dual-executed: leave create/approve,
 * entity link update/audit, connection create/update/
 * remove + token values, journal posters/posting, device
 * create/update/delete + credential value, credential
 * seed/upsert/toggle/reveal + secret values. Money/stock
 * writes stay readback-only, never dual-executed.
 * settings.reads stays deferred (write-in-read). The +18
 * env names are reported to the packet61 coordinator for
 * the shared surfaces (append empty/OFF); surfaces still
 * carry 438 in this batch. Diffs hashed, raw values never
 * logged; kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'hr-leave.overlap-gate',
  'inbox.link-connection-presence',
  'marketing.connection-secret',
  'accounting.backfill-scan',
  'attendance-devices.credential-presence',
  'courier-manager.legacy-credential-secret',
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

describe('packet61-G companions (OFF, +18 coordinator surfaces appended)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182);
    expect(allShadowCompanionEnvNames()).toHaveLength(546);
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/stock/secret legs of this tranche + deferred.
    for (const key of [
      'hr-leave.writes',
      'inbox.writes',
      'marketing.writes',
      'accounting.journal-posting',
      'attendance-devices.crud',
      'courier-manager.writes',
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
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_OVERLAP_GATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_OVERLAP_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_OVERLAP_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_LINK_CONNECTION_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_LINK_CONNECTION_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_LINK_CONNECTION_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_CONNECTION_SECRET',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_CONNECTION_SECRET_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_CONNECTION_SECRET_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_BACKFILL_SCAN',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_BACKFILL_SCAN_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_BACKFILL_SCAN_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_CREDENTIAL_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_CREDENTIAL_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_CREDENTIAL_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_LEGACY_CREDENTIAL_SECRET',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_LEGACY_CREDENTIAL_SECRET_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_LEGACY_CREDENTIAL_SECRET_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(438, 456)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(438, 456)) {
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
      // Coordinator appends the +18 empty/OFF at integration.
      // docker-compose also carries shadow trios for 18 .writes
      // closures outside the companion manifest (546 + 54).
      expect(distinct.size).toBe(rel === 'docker-compose.yml' ? 600 : 546);
      for (const name of tranche) {
        expect(distinct.has(name)).toBe(true);
      }
    }
  });
});

describe('packet61-G service wiring (Prisma live truth)', () => {
  it('hr-leave overlap OFF/killed/no-tenant: repo never called; ON boolean zero-diff', async () => {
    const make = (shadow: ShadowCompareService, overlap: boolean) => {
      const svc = new HrLeaveService(
        {
          leaveRequest: {
            findFirst: jest.fn(async () =>
              overlap ? { id: 'r1' } : null,
            ),
          },
        } as never,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = {
        // Different matching row id: existence only is compared.
        findOverlapId: jest.fn(async () =>
          overlap ? { id: 'r-other' } : null,
        ),
      };
      (svc as never as { overlapGateRepo: unknown }).overlapGateRepo = repo;
      const assertGate = (
        svc as never as {
          assertNoOverlap: (
            a: string,
            b: Date,
            c: Date,
          ) => Promise<void>;
        }
      ).assertNoOverlap.bind(svc);
      return { svc, repo, assertGate };
    };
    const start = new Date('2026-12-20T00:00:00.000Z');
    const end = new Date('2026-12-21T00:00:00.000Z');
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('hr-leave.overlap-gate', mode);
      const { repo, assertGate } = make(shadow, false);
      await expect(
        inTenant(() => assertGate('e1', start, end)),
      ).resolves.toBeUndefined();
      await shadow.drain();
      expect(repo.findOverlapId).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('hr-leave.overlap-gate', 'on');
    const noTenant = make(shadowNoTenant, false);
    await noTenant.assertGate('e1', start, end);
    await shadowNoTenant.drain();
    expect(noTenant.repo.findOverlapId).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('hr-leave.overlap-gate', 'on', (e) =>
      events.push(e),
    );
    const { repo, assertGate } = make(shadow, true);
    await expect(inTenant(() => assertGate('e1', start, end))).rejects.toThrow(
      'Overlapping leave request already exists',
    );
    await shadow.drain();
    expect(repo.findOverlapId).toHaveBeenCalledWith(
      TENANT,
      'e1',
      start,
      end,
      undefined,
    );
    expect(events).toHaveLength(0);
  });

  it('inbox link presence ON: presence shape zero-diff, link update Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('inbox.link-connection-presence', 'on', (e) =>
      events.push(e),
    );
    const update = jest.fn(async () => ({
      id: 'c1',
      channel: 'MESSENGER',
      status: 'CONNECTED',
      salesChannelEntityId: null,
      salesChannelEntity: null,
    }));
    const svc = new InboxChannelsService(
      {
        inboxChannelConnection: {
          findFirst: jest.fn(async () => ({
            id: 'c1',
            channel: 'MESSENGER',
            status: 'CONNECTED',
            metadata: { page: 'p1' },
            accessTokenEnc: 'stored-never-compared',
            refreshTokenEnc: null,
          })),
          update,
        },
        inboxAuditLog: { create: jest.fn(async () => ({})) },
      } as never,
      {} as never,
      {} as never,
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
    const repo = {
      findConnectionExistence: jest.fn(async () => ({
        id: 'c1',
        channel: 'MESSENGER',
        status: 'CONNECTED',
        metadata: { page: 'p1' },
        hasAccessToken: true,
        hasRefreshToken: false,
      })),
    };
    (svc as never as { drizzleLinkConnectionPresenceRepo: unknown }).drizzleLinkConnectionPresenceRepo =
      repo;
    await inTenant(() => svc.linkConnectionEntity('c1', null));
    await shadow.drain();
    expect(repo.findConnectionExistence).toHaveBeenCalledWith(TENANT, 'c1');
    expect(update).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('marketing platform read ON: id/slug zero-diff, create Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('marketing.connection-secret', 'on', (e) =>
      events.push(e),
    );
    const create = jest.fn(async () => ({
      id: 'conn1',
      platformId: 'p1',
      status: 'connected',
      accessTokenEnc: 'stored-never-compared',
      refreshTokenEnc: null,
      platform: { id: 'p1', slug: 'facebook' },
      _count: { adAccounts: 0 },
    }));
    const svc = new MarketingConnectionsService(
      {
        marketingPlatform: {
          findFirst: jest.fn(async () => ({ id: 'p1', slug: 'facebook' })),
        },
        marketingConnection: { create },
        marketingAuditLog: { create: jest.fn(async () => ({})) },
      } as never,
      { encrypt: jest.fn(() => 'ciphertext') } as never,
      { ensureDefaults: jest.fn(async () => {}) } as never,
      {
        hasAdapter: jest.fn(() => true),
        getAdapter: jest.fn(() => ({
          validateConnection: jest.fn(async () => ({
            valid: true,
            providerUserId: 'u1',
          })),
        })),
      } as never,
      undefined,
      { canUse: jest.fn(() => true) } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      platformBySlug: jest.fn(async () => ({ id: 'p1', slug: 'facebook' })),
      createConnection: jest.fn(async () => null),
    };
    (svc as never as { drizzleConnectionSecretRepo: unknown }).drizzleConnectionSecretRepo =
      repo;
    await inTenant(() =>
      svc.create({ provider: 'facebook', accessToken: 'tok' } as never),
    );
    await shadow.drain();
    expect(repo.platformBySlug).toHaveBeenCalledWith(TENANT, 'facebook');
    expect(repo.createConnection).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('accounting backfill scan ON: candidate rows zero-diff, poster Prisma-side once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('accounting.backfill-scan', 'on', (e) =>
      events.push(e),
    );
    const amount = { toString: () => '10.50' };
    const svc = new PaymentJournalService(
      {
        payrollPayment: {
          findMany: jest.fn(async () => [{ id: 'pay1', amount }]),
        },
        supplierPayment: { findMany: jest.fn(async () => []) },
        payment: { findMany: jest.fn(async () => []) },
      } as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      backfillScan: jest.fn(async () => ({
        payroll: [{ id: 'pay1', amount }],
        supplier: [],
        receipts: [],
      })),
    };
    (svc as never as { drizzleJournalRepo: unknown }).drizzleJournalRepo =
      repo;
    const poster = jest.fn(async () => ({
      status: 'would_post',
      journalEntryId: null,
      reason: 'dry_run',
    }));
    (svc as never as { tryPostPayrollPayment: unknown }).tryPostPayrollPayment =
      poster;
    const result = await inTenant(() =>
      svc.backfillRecordedPayments({ dryRun: true, limit: 5 }),
    );
    await shadow.drain();
    expect(repo.backfillScan).toHaveBeenCalledWith(TENANT, 5);
    expect(poster).toHaveBeenCalledTimes(1);
    expect(result.scanned).toBe(1);
    expect(result.wouldPost).toBe(1);
    expect(events).toHaveLength(0);
  });

  it('attendance credential probe ON: presence zero-diff, update Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor(
      'attendance-devices.credential-presence',
      'on',
      (e) => events.push(e),
    );
    const update = jest.fn(async () => ({
      id: 'd1',
      name: 'Gate',
      credentialsEncrypted: 'stored-never-compared',
    }));
    const svc = new AttendanceDevicesService(
      {
        attendanceDevice: {
          findFirst: jest.fn(async () => ({
            id: 'd1',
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
      findDevicePresence: jest.fn(async () => ({
        id: 'd1',
        hasCredentials: true,
      })),
      updateDevice: jest.fn(async () => null),
    };
    (svc as never as { drizzleCredentialPresence: unknown }).drizzleCredentialPresence =
      repo;
    await expect(
      inTenant(() => svc.updateDevice('d1', { name: 'Gate' })),
    ).resolves.toEqual({ id: 'd1', name: 'Gate' });
    await shadow.drain();
    expect(repo.findDevicePresence).toHaveBeenCalledWith(TENANT, 'd1');
    expect(repo.updateDevice).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('courier masked list ON: masked rows zero-diff, seed create never runs', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor(
      'courier-manager.legacy-credential-secret',
      'on',
      (e) => events.push(e),
    );
    const createdAt = new Date('2026-12-01T00:00:00.000Z');
    const updatedAt = new Date('2026-12-02T00:00:00.000Z');
    const couriers = ['carrybee', 'pathao', 'redx', 'steadfast'];
    const create = jest.fn(async () => ({}));
    const controller = new CourierManagerController(
      {} as never,
      {} as never,
      {
        courierCredentials: {
          findMany: jest.fn(async () =>
            couriers.map((courier) => ({
              id: `id-${courier}`,
              courier,
              enabled: true,
              mode: 'live',
              apiKey: 'stored-never-compared',
              credentials: {},
              createdAt,
              updatedAt,
            })),
          ),
          create,
        },
      } as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      listMasked: jest.fn(async () =>
        couriers.map((courier) => ({
          id: `id-${courier}`,
          courier,
          enabled: true,
          mode: 'live',
          fieldsPresent: ['apiKey'],
          createdAt,
          updatedAt,
        })),
      ),
    };
    (controller as never as { drizzleLegacyCredentialRepo: unknown }).drizzleLegacyCredentialRepo =
      repo;
    const rows = await inTenant(() => controller.listCredentials());
    await shadow.drain();
    expect(repo.listMasked).toHaveBeenCalledWith(TENANT, []);
    expect(create).not.toHaveBeenCalled();
    expect(rows).toHaveLength(4);
    expect(rows[0]).toEqual({
      id: 'id-carrybee',
      courier: 'carrybee',
      enabled: true,
      mode: 'live',
      fieldsPresent: ['apiKey'],
      createdAt,
      updatedAt,
    });
    expect(events).toHaveLength(0);
  });
});
