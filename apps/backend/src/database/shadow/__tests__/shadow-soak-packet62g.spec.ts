import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { EmployeesService } from '../../../employees/employees.service';
import { InboxChannelsService } from '../../../inbox/inbox-channels.service';
import { TrackingEligibilityGate } from '../../../tracking/tracking-eligibility-gate';
import { AnalyticsDailyRollupRefreshService } from '../../../business-analytics/rollups/rollup-refresh.service';
import { StoreProductSyncProcessor } from '../../../stores/sync/sync.processors';
import { MediaQueueService } from '../../../media/media-queue/media-queue.service';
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
 * Packet62-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * resolution/presence/gate/coverage/processor/scan pure
 * reads employees.default-preset-resolution (id-only)/
 * inbox.connect-intent-presence/tracking.eligibility-gate
 * (idempotency prefix only)/business-analytics.rollup-
 * coverage (coverage-report leg only)/stores.sync-
 * processor-reads (fanOut id/kind leg only)/media.queue-
 * scans (backfill page leg only) get companions (158
 * total / 474 env names) and shadowReadOrNull wiring at
 * primary read sites only, comparing secret-free
 * projections (resolved id, channelView fields + token
 * presence, source fields + idempotency prefix, coverage
 * dates/count, store id/kind, media id page). Write/
 * money/stock/secret/send legs are never shadowed/dual-
 * executed: employee create, channel asserts/apps/OAuth,
 * tracking capture/dispatch, rollup refresh/backfill +
 * earliest-order leg, sweep/gate reads + sync enqueue/run
 * writes, media enqueue + other scan legs. Money/stock
 * writes stay readback-only, never dual-executed.
 * settings.reads stays deferred (write-in-read). The +18
 * env names are reported to the packet62 coordinator for
 * the shared surfaces (append empty/OFF); surfaces still
 * carry 456 in this batch. Diffs hashed, raw values never
 * logged; kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'employees.default-preset-resolution',
  'inbox.connect-intent-presence',
  'tracking.eligibility-gate',
  'business-analytics.rollup-coverage',
  'stores.sync-processor-reads',
  'media.queue-scans',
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

describe('packet62-G companions (OFF, +18 coordinator surfaces pending)', () => {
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
    // Write/money/stock/secret/send legs of this tranche + deferred.
    for (const key of [
      'employees.writes',
      'inbox.writes',
      'tracking.dispatcher',
      'business-analytics.writes',
      'stores.writes',
      'media.writes',
      'orders.create',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 474 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_DEFAULT_PRESET_RESOLUTION',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_DEFAULT_PRESET_RESOLUTION_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_DEFAULT_PRESET_RESOLUTION_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_CONNECT_INTENT_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_CONNECT_INTENT_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_CONNECT_INTENT_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_ELIGIBILITY_GATE',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_ELIGIBILITY_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_ELIGIBILITY_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_ROLLUP_COVERAGE',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_ROLLUP_COVERAGE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_ROLLUP_COVERAGE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STORES_SYNC_PROCESSOR_READS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_SYNC_PROCESSOR_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_SYNC_PROCESSOR_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_SCANS',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_SCANS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_SCANS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(456, 474)).toEqual(tranche); // packet63-G appended after
    for (const entry of renderPortainerCompanions().slice(456, 474)) {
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
      // Coordinator appended the +18 empty/OFF at integration.
      // docker-compose also carries shadow trios for 18 .writes
      // closures outside the companion manifest (546 + 54).
      expect(distinct.size).toBe(rel === 'docker-compose.yml' ? 600 : 546);
      for (const name of tranche) {
        expect(distinct.has(name)).toBe(true);
      }
    }
  });
});

describe('packet62-G service wiring (Prisma live truth)', () => {
  it('employees preset OFF/killed/no-tenant: repo never called; ON id zero-diff', async () => {
    const make = (shadow: ShadowCompareService) => {
      const svc = new EmployeesService(
        {
          accessPreset: {
            findFirst: jest.fn(async (args: { where: { id?: string } }) =>
              args.where.id ? null : { id: 'mgr1' },
            ),
          },
        } as never,
        undefined,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = {
        resolveDefaultPresetId: jest.fn(async () => 'mgr1'),
      };
      (svc as never as { defaultPresetResolutionRepo: unknown }).defaultPresetResolutionRepo =
        repo;
      const resolve = (
        svc as never as {
          resolveDefaultPresetId: () => Promise<string | undefined>;
        }
      ).resolveDefaultPresetId.bind(svc);
      return { repo, resolve };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('employees.default-preset-resolution', mode);
      const { repo, resolve } = make(shadow);
      await expect(inTenant(resolve)).resolves.toBe('mgr1');
      await shadow.drain();
      expect(repo.resolveDefaultPresetId).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor(
      'employees.default-preset-resolution',
      'on',
    );
    const noTenant = make(shadowNoTenant);
    await expect(noTenant.resolve()).resolves.toBe('mgr1');
    await shadowNoTenant.drain();
    expect(noTenant.repo.resolveDefaultPresetId).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('employees.default-preset-resolution', 'on', (e) =>
      events.push(e),
    );
    const { repo, resolve } = make(shadow);
    await expect(inTenant(resolve)).resolves.toBe('mgr1');
    await shadow.drain();
    expect(repo.resolveDefaultPresetId).toHaveBeenCalledWith(
      TENANT,
      'system-preset-manager',
    );
    expect(events).toHaveLength(0);
  });

  it('inbox connect-intent ON: presence shape zero-diff, OAuth leg not reached', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('inbox.connect-intent-presence', 'on', (e) =>
      events.push(e),
    );
    const connectedAt = new Date('2026-12-01T00:00:00.000Z');
    const svc = new InboxChannelsService(
      {
        inboxChannelConnection: {
          findMany: jest.fn(async () => [
            {
              id: 'c1',
              channel: 'MESSENGER',
              status: 'CONNECTED',
              externalAccountId: 'page1',
              displayName: 'Page',
              salesChannelEntityId: null,
              metadata: { page: 'p1' },
              lastError: null,
              connectedAt,
              accessTokenEnc: 'stored-never-compared',
              refreshTokenEnc: null,
              salesChannelEntity: null,
            },
          ]),
        },
      } as never,
      {
        getApps: jest.fn(async () => ({
          meta: { enabled: false },
          whatsapp: {},
          tiktok: {},
        })),
      } as never,
      {} as never,
      { publish: jest.fn() } as never,
      { canUse: jest.fn(() => true) } as never,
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
      findChannelConnections: jest.fn(async () => [
        {
          id: 'c1',
          channel: 'MESSENGER',
          status: 'CONNECTED',
          externalAccountId: 'page1',
          displayName: 'Page',
          salesChannelEntityId: null,
          metadata: { page: 'p1' },
          lastError: null,
          connectedAt,
          hasAccessToken: true,
          hasRefreshToken: false,
          salesChannelEntity: null,
        },
      ]),
    };
    (svc as never as { drizzleConnectIntentPresenceRepo: unknown }).drizzleConnectIntentPresenceRepo =
      repo;
    const result = await inTenant(() => svc.connectIntent('MESSENGER'));
    await shadow.drain();
    expect(repo.findChannelConnections).toHaveBeenCalledWith(
      TENANT,
      'MESSENGER',
    );
    expect(result.connectedCount).toBe(1);
    expect(result.connectUrl).toBeNull();
    expect(JSON.stringify(result)).not.toContain('stored-never-compared');
    expect(events).toHaveLength(0);
  });

  it('tracking eligibility ON: source-fields zero-diff, raw key never surfaces', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('tracking.eligibility-gate', 'on', (e) =>
      events.push(e),
    );
    const row = {
      id: 'o1',
      source: 'STORE',
      salesChannel: 'SHOPIFY',
      sourcePlatform: null,
      sourceType: null,
      posSessionId: null,
      idempotencyKey: 'store:st1:order:ext1',
      salesChannelType: null,
      marketingChannel: null,
      storeId: 'st1',
      showroomId: null,
    };
    const gate = new TrackingEligibilityGate(attachSqlFake({ order: { findFirst: jest.fn(async () => row) } } as never,
      {
        checkEligibility: jest.fn(async () => ({
          eligible: true,
          category: 'STORE',
          configKey: 'k',
          configValue: true,
          reason: 'ok',
        })),
      } as never,
      undefined,
      flagsOff(),
      shadow,), undefined, attachSqlFake({ order: { findFirst: jest.fn(async () => row) } } as never,
      {
        checkEligibility: jest.fn(async () => ({
          eligible: true,
          category: 'STORE',
          configKey: 'k',
          configValue: true,
          reason: 'ok',
        })),
      } as never,
      undefined,
      flagsOff(),
      shadow,) as never);
    const repo = {
      eligibilityOrder: jest.fn(async () => ({ ...row })),
    };
    (gate as never as { eligibilityGateRepo: unknown }).eligibilityGateRepo =
      repo;
    const result = await inTenant(() =>
      gate.checkOrderEvent('Purchase', 'o1'),
    );
    await shadow.drain();
    expect(repo.eligibilityOrder).toHaveBeenCalledWith(TENANT, 'o1');
    expect(result.eligible).toBe(true);
    expect(result.metadata.orderId).toBe('o1');
    expect(JSON.stringify(result)).not.toContain('ext1');
    expect(events).toHaveLength(0);
  });

  it('business-analytics coverage ON: dates/count zero-diff, no rollup write', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('business-analytics.rollup-coverage', 'on', (e) =>
      events.push(e),
    );
    const d1 = new Date('2026-12-01T00:00:00.000Z');
    const d2 = new Date('2026-12-02T00:00:00.000Z');
    const agg = {
      _min: { date: d1 },
      _max: { date: d2 },
      _count: { _all: 2 },
    };
    const svc = new AnalyticsDailyRollupRefreshService(attachSqlFake({
        analyticsDailyRollup: {
          // Unsorted Prisma groupBy: snapshot sorts both legs.
          groupBy: jest.fn(async () => [{ date: d2 }, { date: d1 }]),
          aggregate: jest.fn(async () => agg)), },
      } as never,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      shadow,, undefined, attachSqlFake({
        analyticsDailyRollup: {
          // Unsorted Prisma groupBy: snapshot sorts both legs.
          groupBy: jest.fn(async () => [{ date: d2 }, { date: d1 }]),
          aggregate: jest.fn(async () => agg)) as never);
    const repo = {
      rollupCoverage: jest.fn(async () => ({
        grouped: [{ date: d1 }, { date: d2 }],
        agg,
      })),
    };
    (svc as never as { drizzleWrites: unknown }).drizzleWrites = repo;
    const result = await svc.coverageReport(TENANT, {
      fromDay: '2026-12-01',
      toDay: '2026-12-02',
    });
    await shadow.drain();
    expect(repo.rollupCoverage).toHaveBeenCalledWith(
      TENANT,
      '2026-12-01',
      '2026-12-02',
    );
    expect(result.totalRows).toBe(2);
    expect(result.missingDays).toEqual([]);
    expect(events).toHaveLength(0);
  });

  it('stores fanOut ON: id/kind zero-diff, enqueue Prisma-side once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('stores.sync-processor-reads', 'on', (e) =>
      events.push(e),
    );
    const enqueue = jest.fn(async () => ({}));
    const proc = new StoreProductSyncProcessor(
      {
        store: {
          findMany: jest.fn(async () => [
            { id: 's2', kind: 'SHOPIFY', credentials: 'never-compared' },
            { id: 's1', kind: 'NATIVE' },
          ]),
        },
      } as never,
      {} as never,
      {
        begin: jest.fn(async (args: { storeId: string }) => ({
          id: `run-${args.storeId}`,
        })),
        finish: jest.fn(async () => ({})),
      } as never,
      { enqueue } as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      fanOutStores: jest.fn(async () => [
        { id: 's1', kind: 'NATIVE' },
        { id: 's2', kind: 'SHOPIFY' },
      ]),
    };
    (proc as never as { syncReadsRepo: unknown }).syncReadsRepo = repo;
    const fanOut = (
      proc as never as {
        fanOut: (job: unknown) => Promise<{
          childRunIds: string[];
          excludedNativeCount: number;
        }>;
      }
    ).fanOut.bind(proc);
    const result = await inTenant(() =>
      fanOut({ data: { batchRunId: 'b1', scope: 'PRODUCT' } }),
    );
    await shadow.drain();
    expect(repo.fanOutStores).toHaveBeenCalledWith(TENANT);
    expect(result.childRunIds).toEqual(['run-s2']);
    expect(result.excludedNativeCount).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('media backfill ON: id page zero-diff, enqueue once per live row', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('media.queue-scans', 'on', (e) =>
      events.push(e),
    );
    const add = jest.fn(async () => ({}));
    const svc = new MediaQueueService({ add } as never, attachSqlFake({
        media: {
          findMany: jest
            .fn()
            .mockResolvedValueOnce([{ id: 'm1' }])
            .mockResolvedValueOnce([]),
        },
      } as never), {} as never, {} as never, undefined, attachSqlFake({
        media: {
          findMany: jest
            .fn()
            .mockResolvedValueOnce([{ id: 'm1' }])
            .mockResolvedValueOnce([]),
        },
      } as never) as never, flagsOff(), shadow);
    const repo = {
      uploadedPage: jest
        .fn()
        .mockResolvedValueOnce([{ id: 'm1' }])
        .mockResolvedValueOnce([]),
    };
    (svc as never as { queueScansRepo: unknown }).queueScansRepo = repo;
    const result = await inTenant(() => svc.backfill({ batchSize: 2 }));
    await shadow.drain();
    expect(repo.uploadedPage).toHaveBeenNthCalledWith(
      1,
      TENANT,
      undefined,
      2,
    );
    expect(repo.uploadedPage).toHaveBeenNthCalledWith(2, TENANT, 'm1', 2);
    expect(result).toEqual({ queued: 1 });
    expect(add).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });
});
