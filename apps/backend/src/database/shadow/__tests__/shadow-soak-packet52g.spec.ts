import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { CachePurgeService } from '../../../cache-purge/cache-purge.service';
import { DashboardQueryService } from '../../../security-dashboard/services/dashboard-query.service';
import { RtnService } from '../../../rtn/rtn.service';
import { MonitoringService } from '../../../tracking/monitoring.service';
import { TenantLimitsService } from '../../../entitlements/tenant-limits.service';
import { TenantEntitlementsService } from '../../../tenancy/tenant-entitlements.service';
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
 * Packet52-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * ops/identity pure reads cache-purge/security-dashboard/rtn/
 * tracking/entitlements/feature-flags get companions (98 total /
 * 294 env names) and shadowReadOrNull wiring at primary read
 * sites only, comparing assembled shapes. Write/money/stock legs
 * are never shadowed/dual-executed: cache purge/version-bump/
 * revalidate, retention update, RTN create/finalize stock
 * restore, tracking capture/dispatch/replay/DLQ, limit
 * enforcement, quota cache writes (live-only, cache-miss count
 * compared). settings.reads stays deferred (write-in-read).
 * +18 env names appended empty/OFF to all 4 surfaces in this
 * batch. Diffs hashed, raw values never logged; kill-switch
 * wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'cache-purge.reads',
  'security-dashboard.reads',
  'rtn.reads',
  'tracking.reads',
  'entitlements.reads',
  'feature-flags.reads',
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

describe('packet52-G companions + surfaces (OFF, +18 appended)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces // +18 packet53-G, surfaces pending coordinator
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/stock legs of this tranche + deferred settings.
    for (const key of [
      'cache-purge.writes',
      'security-dashboard.aggregator',
      'rtn.create',
      'rtn.finalize-full-return',
      'tracking.dispatcher',
      'entitlements.writes',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('all 294 OFF verbatim on surfaces; tranche +18, none =true', () => {
    // Packet53-G: surfaces carry first 294 until coordinator appends +18.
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
      'DRIZZLE_SHADOW_CLOSURE_CACHE_PURGE_READS',
      'DRIZZLE_SHADOW_CLOSURE_CACHE_PURGE_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_CACHE_PURGE_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_DASHBOARD_READS',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_DASHBOARD_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_DASHBOARD_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_RTN_READS',
      'DRIZZLE_SHADOW_CLOSURE_RTN_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_RTN_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_READS',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ENTITLEMENTS_READS',
      'DRIZZLE_SHADOW_CLOSURE_ENTITLEMENTS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ENTITLEMENTS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_FEATURE_FLAGS_READS',
      'DRIZZLE_SHADOW_CLOSURE_FEATURE_FLAGS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_FEATURE_FLAGS_READS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(276, 294)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(276, 294)) {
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
        /DRIZZLE_SHADOW_CLOSURE_(CACHE_PURGE|SECURITY_DASHBOARD|RTN|TRACKING|ENTITLEMENTS|FEATURE_FLAGS)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet52-G service wiring (Prisma live truth)', () => {
  it('cache-purge OFF/killed/no-tenant: repo never called; ON compared', async () => {
    const prisma = {
      systemSetting: {
        findFirst: jest.fn(async () => ({ value: 'v7' })),
      },
    } as never;
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('cache-purge.reads', mode);
      const svc = new CachePurgeService(attachSqlFake(prisma), {} as never, attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { getSettingValue: jest.fn(async () => 'v7') };
      (svc as never as { drizzleWrites: unknown }).drizzleWrites = repo;
      await expect(inTenant(() => svc.getCacheVersion())).resolves.toEqual({
        version: 'v7',
      });
      await shadow.drain();
      expect(repo.getSettingValue).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowOn = shadowFor('cache-purge.reads', 'on');
    const svcPublic = new CachePurgeService(attachSqlFake(prisma), {} as never, attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = { getSettingValue: jest.fn(async () => 'v7') };
    (svcPublic as never as { drizzleWrites: unknown }).drizzleWrites =
      repoPublic;
    const savedNodeEnv = process.env.NODE_ENV;
    const savedDefaultTenant = process.env.DEFAULT_TENANT_ID;
    process.env.NODE_ENV = 'production';
    delete process.env.DEFAULT_TENANT_ID;
    try {
      await svcPublic.getCacheVersion();
    } finally {
      process.env.NODE_ENV = savedNodeEnv;
      if (savedDefaultTenant !== undefined) {
        process.env.DEFAULT_TENANT_ID = savedDefaultTenant;
      }
    }
    await shadowOn.drain();
    expect(repoPublic.getSettingValue).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('cache-purge.reads', 'on', (e) => events.push(e));
    const svc = new CachePurgeService(attachSqlFake(prisma), {} as never, attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = { getSettingValue: jest.fn(async () => 'v7') };
    (svc as never as { drizzleWrites: unknown }).drizzleWrites = repo;
    await expect(inTenant(() => svc.getCacheVersion())).resolves.toEqual({
      version: 'v7',
    });
    await shadow.drain();
    expect(repo.getSettingValue).toHaveBeenCalledWith(TENANT, 'cache_version');
    expect(events).toHaveLength(0);
  });

  it('security-dashboard ON: summary/trends assembled zero-diff', async () => {
    const counts = [5, 20, 2, 1];
    let i = 0;
    const trendRow = {
      date: new Date('2026-12-18T00:00:00.000Z'),
      count: 3,
      severity: 'HIGH',
      eventType: 'login_failed',
    };
    const shadow = shadowFor('security-dashboard.reads', 'on');
    const svc = new DashboardQueryService(
      {
        securityEvent: { count: jest.fn(async () => counts[i++]) },
        blockedIp: { count: jest.fn(async () => 2) },
        blockedPhone: { count: jest.fn(async () => 1) },
        securityEventDaily: {
          findFirst: jest.fn(async () => ({
            eventType: 'login_failed',
            count: 9,
          })),
          findMany: jest.fn(async () => [trendRow]),
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      summary: jest.fn(async () => ({
        totalEvents1h: 5,
        totalEvents24h: 20,
        activeBlocks: 3,
        autoBlocks24h: 2,
        criticalEvents24h: 1,
        topEventType: { eventType: 'login_failed', count: 9 },
      })),
      trends: jest.fn(async () => [trendRow]),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.getSummary())).resolves.toMatchObject({
      totalEvents24h: 20,
      activeBlocks: 3,
      redisStatus: 'connected',
    });
    await expect(
      inTenant(() =>
        svc.getTrends(
          'daily',
          new Date('2026-12-17T00:00:00.000Z'),
          new Date('2026-12-18T00:00:00.000Z'),
        ),
      ),
    ).resolves.toMatchObject({ interval: 'daily' });
    await shadow.drain();
    expect(repo.summary).toHaveBeenCalledWith(
      TENANT,
      expect.any(Date),
      expect.any(Date),
    );
    expect(repo.trends).toHaveBeenCalledWith(
      TENANT,
      'daily',
      expect.any(Date),
      expect.any(Date),
      undefined,
    );
  });

  it('rtn ON: preview/list/detail compared, hashed diff only', async () => {
    const preview = {
      id: 'rtn1',
      displayId: 'RTN-SECRET-777',
      createdAt: new Date('2026-12-18T00:00:00.000Z'),
      returnedAt: null,
      status: { name: 'Return Pending' },
      _count: { items: 2 },
    };
    const detail = { id: 'rtn1', displayId: 'RTN-SECRET-777', trashedAt: null };
    const events: unknown[] = [];
    const shadow = shadowFor('rtn.reads', 'on', (e) => events.push(e));
    const svc = new RtnService(
      {
        order: {
          findFirst: jest.fn(async (args: { where: { id?: string } }) =>
            args.where.id ? detail : preview,
          ),
          findMany: jest.fn(async () => [preview]),
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findForOriginalOrder: jest.fn(async () => ({
        ...preview,
        displayId: 'RTN-SECRET-888',
      })),
      findAllForOriginalOrder: jest.fn(async () => [preview]),
      findById: jest.fn(async () => detail),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(
      inTenant(() => svc.findForOriginalOrder('ord1')),
    ).resolves.toEqual({
      id: 'rtn1',
      displayId: 'RTN-SECRET-777',
      status: 'Return Pending',
      itemCount: 2,
    });
    await expect(
      inTenant(() => svc.findAllForOriginalOrder('ord1')),
    ).resolves.toHaveLength(1);
    await expect(inTenant(() => svc.findById('rtn1'))).resolves.toEqual(detail);
    await shadow.drain();
    expect(repo.findForOriginalOrder).toHaveBeenCalledWith(TENANT, 'ord1');
    expect(repo.findAllForOriginalOrder).toHaveBeenCalledWith(TENANT, 'ord1');
    expect(repo.findById).toHaveBeenCalledWith(TENANT, 'rtn1');
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('RTN-SECRET-777');
    expect(serialized).not.toContain('RTN-SECRET-888');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });

  it('tracking ON: volume/funnel/histogram/failures zero-diff', async () => {
    const range = {
      from: new Date('2026-12-17T00:00:00.000Z'),
      to: new Date('2026-12-18T00:00:00.000Z'),
    };
    const shadow = shadowFor('tracking.reads', 'on');
    const svc = new MonitoringService(
      {
        trackingSnapshot: {
          groupBy: jest.fn(async () => [{ eventType: 'Purchase', _count: 4 }]),
        },
        trackingDispatch: {
          groupBy: jest.fn(async (args: { by: string[] }) =>
            args.by[0] === 'status'
              ? [{ status: 'SENT', _count: 3 }]
              : args.by[0] === 'attemptCount'
                ? [{ attemptCount: 1, _count: 2 }]
                : [{ errorMsg: 'boom', _count: 1 }],
          ),
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      volumeByEventType: jest.fn(async () => [{ key: 'Purchase', count: 4 }]),
      dispatchFunnelCounts: jest.fn(async () => [{ key: 'SENT', count: 3 }]),
      retryHistogram: jest.fn(async () => [{ attemptCount: 1, count: 2 }]),
      topFailures: jest.fn(async () => [{ errorMsg: 'boom', count: 1 }]),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(
      inTenant(() => svc.getVolumeByEventType(range)),
    ).resolves.toEqual([{ eventType: 'Purchase', count: 4 }]);
    await expect(
      inTenant(() => svc.getDispatchFunnel('meta', range)),
    ).resolves.toMatchObject({ sent: 3, pending: 0 });
    await expect(inTenant(() => svc.getRetryHistogram(range))).resolves.toEqual(
      [{ attemptCount: 1, count: 2 }],
    );
    await expect(
      inTenant(() => svc.getTopFailures(10, range)),
    ).resolves.toEqual([{ errorMsg: 'boom', count: 1 }]);
    await shadow.drain();
    expect(repo.volumeByEventType).toHaveBeenCalledWith(TENANT, range);
    expect(repo.dispatchFunnelCounts).toHaveBeenCalledWith(
      TENANT,
      'meta',
      range,
    );
    expect(repo.retryHistogram).toHaveBeenCalledWith(TENANT, range);
    expect(repo.topFailures).toHaveBeenCalledWith(TENANT, 10, range);
  });

  it('entitlements/feature-flags ON: counts compared, cache live-only', async () => {
    const shadow = shadowFor('entitlements.reads', 'on');
    const limits = new TenantLimitsService(
      {} as never,
      {
        order: {
          count: jest.fn(async (args: { where: Record<string, unknown> }) =>
            'storeId' in args.where
              ? args.where.storeId === null
                ? 6
                : 3
              : 10,
          ),
        },
        courierCredentialSet: {
          groupBy: jest.fn(async () => [
            { courier: 'pathao', _count: { _all: 2 } },
            { courier: 'steadfast', _count: { _all: 1 } },
          ]),
        },
      } as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      ordersBreakdown: jest.fn(async () => ({
        total: 10,
        storefront: 6,
        imported: 3,
      })),
      courierGroupCounts: jest.fn(async () => [
        { courier: 'pathao', count: 2 },
        { courier: 'steadfast', count: 1 },
      ]),
    };
    (limits as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => limits.getOrdersBreakdown())).resolves.toEqual({
      total: 10,
      storefront: 6,
      imported: 3,
      other: 1,
    });
    await expect(
      inTenant(() => limits.getCourierAccountCounts()),
    ).resolves.toEqual({ total: 3, maxPerCourier: 2 });
    await shadow.drain();
    expect(repo.ordersBreakdown).toHaveBeenCalledWith(
      TENANT,
      expect.any(Date),
      null,
    );
    expect(repo.courierGroupCounts).toHaveBeenCalledWith(TENANT);

    const fShadow = shadowFor('feature-flags.reads', 'on');
    const record = {
      id: TENANT,
      quotaState: {
        included: 10,
        periodStart: '2026-12-01T00:00:00.000Z',
        periodEnd: '2027-01-01T00:00:00.000Z',
        posGraceOrders: 2,
        postpaid: false,
      },
    };
    const entitlements = new TenantEntitlementsService({
        resolveById: jest.fn(() => record), attachSqlFake(resolveBySlug: jest.fn(() => undefined),
      } as never,
      { order: { count: jest.fn(async () => 7) } } as never,
      undefined,
      flagsOff(),
      fShadow,), attachSqlFake(resolveBySlug: jest.fn(() => undefined),
      } as never,
      { order: { count: jest.fn(async () => 7) } } as never,
      undefined,
      flagsOff(),
      fShadow,) as never);
    const fRepo = { countQuotaOrders: jest.fn(async () => 7) };
    (entitlements as never as { drizzleReads: unknown }).drizzleReads = fRepo;
    await expect(
      inTenant(() => entitlements.getQuotaState()),
    ).resolves.toMatchObject({ used: 7, exhausted: false });
    // Second call hits the live-only quota cache: no re-compare.
    await expect(
      inTenant(() => entitlements.getQuotaState()),
    ).resolves.toMatchObject({ used: 7 });
    await fShadow.drain();
    expect(fRepo.countQuotaOrders).toHaveBeenCalledTimes(1);
    expect(fRepo.countQuotaOrders).toHaveBeenCalledWith(
      TENANT,
      new Date('2026-12-01T00:00:00.000Z'),
      new Date('2027-01-01T00:00:00.000Z'),
    );
  });
});
