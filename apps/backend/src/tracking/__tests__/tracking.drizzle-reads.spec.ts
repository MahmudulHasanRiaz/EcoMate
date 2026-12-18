import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DlqService } from '../dlq.service';
import { MonitoringController } from '../monitoring.controller';
import { MonitoringService } from '../monitoring.service';
import {
  mapTrackingDispatchEventRow,
} from '../tracking-drizzle.repository';
import type { MonitoringDateRange } from '../dto/monitoring.dto';

/**
 * Dual-path read tests (packet9 batch A, checkout-leads pattern).
 * Selection goes through the closure-flag system only
 * ('tracking.reads'); these tests build a real
 * ClosureFlagsService from env objects so the matrix below is
 * the production selection logic, not a stub.
 *
 * Scope under test: MonitoringService aggregates,
 * DlqService.getStats dead count, MonitoringController
 * timeline. Packet11-B adds purchase reconciliation + replay/
 * identity/context/source-policy/reconciler reads (separate
 * spec); secret settings reads and every write path stay on
 * Prisma even with the closure enabled.
 *
 * 'tracking.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the packet9
 * integration packet, which this batch must not touch. Every
 * test therefore passes an injected registry containing the key;
 * there is deliberately no real-shipped-registry test. Fakes
 * only for Prisma/DatabaseService: these prove flag selection,
 * SQL/parameter shape and result-shape logic — they are NOT
 * golden/equivalence proof against a real DB (DEC-22), which
 * lives in test/golden/packet9-tracking.golden.spec.ts and must
 * pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const range: MonitoringDateRange = {
  from: new Date('2026-12-17T00:00:00.000Z'),
  to: new Date('2026-12-17T23:59:59.999Z'),
  fromStr: '2026-12-17',
  toStr: '2026-12-17',
} as MonitoringDateRange;

const REGISTERED = {
  'tracking.reads': {
    owner: 'drizzle-migration',
    description:
      'Tracking module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tracking Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'tracking.reads',
  });
}

type SqlHandler = (
  sql: string,
  params: unknown[],
) => Record<string, unknown>[];

function makeDatabase(handler: SqlHandler) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return handler(sql, params);
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query, calls };
}

function makePrisma() {
  return {
    trackingSnapshot: {
      groupBy: jest.fn().mockResolvedValue([{ eventType: 'Purchase', _count: 3 }]),
      count: jest.fn().mockResolvedValue(10),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    trackingDispatch: {
      groupBy: jest.fn().mockResolvedValue([{ status: 'SENT', _count: 2 }]),
      count: jest.fn().mockResolvedValue(4),
      findMany: jest.fn().mockResolvedValue([]),
    },
    trackingContext: { count: jest.fn().mockResolvedValue(6) },
    trackingOutbox: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(1),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    trackingDispatchEvent: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    systemSetting: { findMany: jest.fn().mockResolvedValue([]) },
    order: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
}

function makeMonitoring(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): MonitoringService {
  return new MonitoringService(
    prisma as never,
    { getStats: jest.fn().mockResolvedValue({ deadCount: 5, dlqDepth: 2 }) } as never,
    { get: jest.fn().mockResolvedValue('true') } as never,
    {
      getJobCounts: jest.fn().mockResolvedValue({
        waiting: 1, active: 2, delayed: 0, failed: 0, completed: 5,
      }),
      isPaused: jest.fn().mockResolvedValue(false),
    } as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}

const countRow = (count: number) => [{ count: String(count) }];

describe('Row mapping (exact Prisma shape, no widening)', () => {
  it('mapTrackingDispatchEventRow: key order, nulls, date normalisation', () => {
    const mapped = mapTrackingDispatchEventRow({
      tenantId: TENANT_ID,
      id: 'evt-1',
      snapshotId: 'snap-1',
      eventId: 'purchase_1',
      orderId: null,
      ctxId: 'ctx-1',
      provider: 'meta',
      queueJobId: null,
      fromStatus: 'PENDING',
      toStatus: 'SENT',
      attempt: 1,
      message: null,
      createdAt: '2026-12-17T10:00:00.000Z',
    });
    expect(Object.keys(mapped)).toEqual([
      'tenantId', 'id', 'snapshotId', 'eventId', 'orderId', 'ctxId',
      'provider', 'queueJobId', 'fromStatus', 'toStatus', 'attempt',
      'message', 'createdAt',
    ]);
    expect(mapped.createdAt).toEqual(new Date('2026-12-17T10:00:00.000Z'));
    expect(mapped.orderId).toBeNull();
  });
});

describe('closure-flag selection (fail-to-Prisma matrix)', () => {
  it('flag off by default: Prisma path, DatabaseService untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const service = makeMonitoring(prisma, database, makeFlags({}));
    await expect(
      inTenant(() => service.getVolumeByEventType(range)),
    ).resolves.toEqual([{ eventType: 'Purchase', count: 3 }]);
    expect(prisma.trackingSnapshot.groupBy).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master switch off: Prisma path even when closure listed', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const service = makeMonitoring(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURES: 'tracking.reads' }),
    );
    await inTenant(() => service.getVolumeByEventType(range));
    expect(prisma.trackingSnapshot.groupBy).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort mismatch: Prisma path; cohort match: Drizzle path', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => [
      { key: 'Purchase', count: '7' },
    ]);
    const flags = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURE_TRACKING_READS: 'true',
      DRIZZLE_CLOSURE_TRACKING_READS_TENANTS: TENANT_ID,
    });
    const service = makeMonitoring(prisma, database, flags);
    await inTenant(
      () => service.getVolumeByEventType(range),
      OTHER_TENANT_ID,
    );
    expect(prisma.trackingSnapshot.groupBy).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
    await expect(
      inTenant(() => service.getVolumeByEventType(range)),
    ).resolves.toEqual([{ eventType: 'Purchase', count: 7 }]);
    expect(withTenant).toHaveBeenCalledWith(
      TENANT_ID,
      expect.any(Function),
      { accessMode: 'read-only', operationClass: 'read' },
    );
  });

  it('no tenant context + cohort configured: Prisma path (no new requirement)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const flags = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURE_TRACKING_READS: 'true',
      DRIZZLE_CLOSURE_TRACKING_READS_TENANTS: TENANT_ID,
    });
    const service = makeMonitoring(prisma, database, flags);
    await expect(service.getVolumeByEventType(range)).resolves.toEqual([
      { eventType: 'Purchase', count: 3 },
    ]);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired: throws, never silent Prisma', async () => {
    const prisma = makePrisma();
    const service = makeMonitoring(prisma, undefined, enabledFlags());
    await expect(
      inTenant(() => service.getVolumeByEventType(range)),
    ).rejects.toThrow('not wired into TrackingModule');
    expect(prisma.trackingSnapshot.groupBy).not.toHaveBeenCalled();
  });

  it('Drizzle error surfaces; no fallback to Prisma', async () => {
    const prisma = makePrisma();
    const database = {
      withTenant: jest.fn().mockRejectedValue(new Error('pool down')),
    };
    const service = makeMonitoring(prisma, database, enabledFlags());
    await expect(
      inTenant(() => service.getVolumeByEventType(range)),
    ).rejects.toThrow('pool down');
    expect(prisma.trackingSnapshot.groupBy).not.toHaveBeenCalled();
  });
});

describe('enabled path: shapes, SQL tenant predicate, parameters', () => {
  it('volume + funnel + retry + top failures', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((sql) => {
      if (sql.includes('GROUP BY "eventType"')) {
        return [
          { key: 'AddToCart', count: '5' },
          { key: 'Purchase', count: '9' },
        ];
      }
      if (sql.includes('GROUP BY status')) {
        return [
          { key: 'PENDING', count: '1' },
          { key: 'SENT', count: '8' },
          { key: 'BOGUS', count: '2' },
        ];
      }
      if (sql.includes('GROUP BY "attemptCount"')) {
        return [
          { attemptCount: 2, count: '3' },
          { attemptCount: 1, count: '4' },
        ];
      }
      if (sql.includes('GROUP BY "errorMsg"')) {
        return [{ errorMsg: 'x'.repeat(400), count: '6' }];
      }
      return [];
    });
    const service = makeMonitoring(prisma, database, enabledFlags());
    await inTenant(async () => {
      await expect(service.getVolumeByEventType(range)).resolves.toEqual([
        { eventType: 'AddToCart', count: 5 },
        { eventType: 'Purchase', count: 9 },
      ]);
      await expect(
        service.getDispatchFunnel('meta', range),
      ).resolves.toEqual({
        pending: 1, sending: 0, sent: 8, retry: 0,
        failed: 0, dead: 0, skipped: 0, deduped: 0,
      });
      await expect(service.getRetryHistogram(range)).resolves.toEqual([
        { attemptCount: 1, count: 4 },
        { attemptCount: 2, count: 3 },
      ]);
      const top = await service.getTopFailures(10, range);
      expect(top[0].errorMsg).toHaveLength(300);
      expect(top[0].count).toBe(6);
    });
    for (const call of calls) {
      expect(call.sql).toContain('tenant_id = $1');
      expect(call.params[0]).toBe(TENANT_ID);
    }
    // Range bounds bind as UTC wall-time text, never Date objects.
    expect(calls[0].params).toEqual([
      TENANT_ID,
      '2026-12-17T00:00:00.000',
      '2026-12-17T23:59:59.999',
    ]);
    expect(prisma.trackingSnapshot.groupBy).not.toHaveBeenCalled();
    expect(prisma.trackingDispatch.groupBy).not.toHaveBeenCalled();
  });

  it('freshness percentile shaping shared with Prisma path', async () => {
    const prisma = makePrisma();
    const base = new Date('2026-12-17T10:00:00.000Z');
    const { database } = makeDatabase(() =>
      [10, 20, 30, 100].map((sec) => ({
        createdAt: base,
        dispatchedAt: new Date(base.getTime() + sec * 1000),
      })),
    );
    const service = makeMonitoring(prisma, database, enabledFlags());
    await expect(
      inTenant(() => service.getFreshness(range)),
    ).resolves.toEqual({
      avgCaptureToDispatchSec: 40,
      p95CaptureToDispatchSec: 100,
    });
  });

  it('dedup + mirror + emq JSONB path fragments', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((sql) => {
      if (sql.includes("'{meta,fbp,value}'")) return countRow(3);
      if (sql.includes("'{meta,fbc,value}'")) return countRow(2);
      if (sql.includes("'{source}'")) return countRow(7);
      if (sql.includes('starts_with(message')) return countRow(1);
      if (sql.includes('"TrackingSnapshot"')) return countRow(10);
      if (sql.includes('"TrackingContext"')) return countRow(8);
      if (sql.includes('"TrackingOutbox"')) return countRow(10);
      if (sql.includes('"TrackingDispatch"')) return countRow(20);
      return countRow(0);
    });
    const service = makeMonitoring(prisma, database, enabledFlags());
    await inTenant(async () => {
      await expect(service.getDedupKeyUsage(range)).resolves.toEqual([
        { key: 'event_id', events: 10 },
        { key: 'context_external_id', events: 8 },
        { key: 'fbp', events: 3 },
        { key: 'fbc', events: 2 },
      ]);
      await expect(service.getMirrorCapture(range)).resolves.toEqual({
        totalSnapshots: 10,
        browserOrigin: 7,
        serverOrigin: 3,
        browserMirrorRatio: 0.7,
      });
      await expect(service.getEmqProxy(range)).resolves.toEqual({
        windowedDispatches: 20,
        qualityFlagged: 1,
        noEmPhShare: 0.05,
      });
    });
    const sql = calls.map((c) => c.sql).join('\n');
    expect(sql).toContain("identifiers #> '{meta,fbp,value}' IS NOT NULL");
    expect(sql).toContain(`"configSnapshot" #> '{source}' = '"browser"'::jsonb`);
    expect(sql).toContain("starts_with(message, 'match-key quality:')");
    expect(sql).not.toContain('LIKE');
  });

  it('relay health counts + runtime sending; setting read stays Prisma-side', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase((sql) => {
      if (sql.includes(`status = 'PENDING'`) && sql.includes('count(*)')) {
        return countRow(4);
      }
      if (sql.includes('ORDER BY "nextAttemptAt"')) {
        return [{ nextAttemptAt: new Date(Date.now() - 90_000) }];
      }
      if (sql.includes(`status = 'CLAIMED'`)) return countRow(2);
      if (sql.includes(`status = 'SENDING'`)) return countRow(3);
      return countRow(0);
    });
    const service = makeMonitoring(prisma, database, enabledFlags());
    const relay = await inTenant(() => service.getRelayHealth());
    expect(relay.relayEnabled).toBe(true);
    expect(relay.pendingCount).toBe(4);
    expect(relay.claimedCount).toBe(2);
    expect(relay.oldestPendingAgeSec).toBeGreaterThanOrEqual(89);
    const runtime = await inTenant(() => service.getRuntimeHealth());
    expect(runtime.dispatcher).toEqual({ sending: 3 });
    expect(prisma.trackingOutbox.count).not.toHaveBeenCalled();
    expect(prisma.trackingDispatch.count).not.toHaveBeenCalled();
  });

  it('quality rates + identity coverage', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((sql) => {
      if (sql.includes('GROUP BY status')) {
        return [
          { key: 'SENT', count: '8' },
          { key: 'RETRY', count: '1' },
          { key: 'FAILED', count: '1' },
        ];
      }
      if (sql.includes(`message = 'replay'`)) return countRow(2);
      if (sql.includes(`message = 'capture dedup'`)) return countRow(5);
      if (sql.includes("'{source}'")) return countRow(6);
      if (sql.includes('starts_with(message')) return countRow(1);
      if (sql.includes("payload #> '{customer,email}'")) return countRow(9);
      if (sql.includes('payload #>')) return countRow(5);
      if (sql.includes('ip <>')) return countRow(8);
      if (sql.includes('"userAgent" <>')) return countRow(7);
      if (sql.includes('"attemptCount" > 0')) return countRow(3);
      if (sql.includes('"TrackingSnapshot"')) return countRow(10);
      if (sql.includes('"TrackingContext"')) return countRow(10);
      if (sql.includes('"TrackingOutbox"')) return countRow(10);
      if (sql.includes('"TrackingDispatch"')) return countRow(10);
      return countRow(0);
    });
    const service = makeMonitoring(prisma, database, enabledFlags());
    const quality = await inTenant(() => service.getQualityRates(range));
    expect(quality).toMatchObject({
      windowedDispatches: 10,
      sent: 8,
      failed: 1,
      retried: 1,
      dedupedCaptures: 5,
      capturedSnapshots: 10,
      replayed: 2,
      dedupRate: 5 / 15,
      retryRate: 0.3,
    });
    const coverage = await inTenant(() =>
      service.getIdentityCoverage(range),
    );
    expect(coverage).toHaveLength(10);
    expect(coverage[0]).toEqual({
      field: 'email', base: 'snapshot', count: 9, total: 10, coverage: 0.9,
    });
    expect(coverage[8]).toEqual({
      field: 'ip', base: 'context', count: 8, total: 10, coverage: 0.8,
    });
    for (const call of calls) {
      expect(call.sql).toContain('tenant_id = $1');
      expect(call.params[0]).toBe(TENANT_ID);
    }
  });

  it('purchase reconciliation rides closure when enabled (packet11-B)', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((sql) => {
      if (sql.includes('"SystemSetting"')) return [];
      if (sql.includes('count(*)') && sql.includes('"Order"')) {
        return countRow(0);
      }
      return [];
    });
    const service = makeMonitoring(prisma, database, enabledFlags());
    const result = await inTenant(() =>
      service.getPurchaseReconciliation(range),
    );
    expect(result.newOrders).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.sql).toContain('tenant_id = $1');
      expect(call.params[0]).toBe(TENANT_ID);
    }
    expect(prisma.systemSetting.findMany).not.toHaveBeenCalled();
    expect(prisma.order.findMany).not.toHaveBeenCalled();
    expect(prisma.order.count).not.toHaveBeenCalled();
  });
});

describe('DlqService + MonitoringController timeline', () => {
  it('dead count rides closure; queue depth unchanged', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(() => countRow(11));
    const dlq = new DlqService(
      prisma as never,
      { count: jest.fn().mockResolvedValue(4) } as never,
      database as never,
      enabledFlags(),
    );
    await expect(inTenant(() => dlq.getStats())).resolves.toEqual({
      deadCount: 11,
      dlqDepth: 4,
    });
    expect(calls[0].sql).toContain(`status = 'DEAD'`);
    expect(prisma.trackingOutbox.count).not.toHaveBeenCalled();
  });

  it('timeline shape + unknown event nulls', async () => {
    const prisma = makePrisma();
    const eventRow = {
      tenantId: TENANT_ID,
      id: 'evt-1',
      snapshotId: 'snap-1',
      eventId: 'purchase_1',
      orderId: 'ORD-1',
      ctxId: null,
      provider: 'meta',
      queueJobId: null,
      fromStatus: null,
      toStatus: 'PENDING',
      attempt: null,
      message: 'capture',
      createdAt: new Date('2026-12-17T10:00:00.000Z'),
    };
    const { database } = makeDatabase((sql, params) => {
      if (params[1] === 'ghost_1') return [];
      if (sql.includes('"TrackingSnapshot"')) {
        return [{ id: 'snap-1', eventType: 'Purchase' }];
      }
      if (sql.includes('"TrackingDispatchEvent"')) return [eventRow];
      if (sql.includes('"TrackingOutbox"')) return [{ status: 'SENT' }];
      return [];
    });
    const controller = new MonitoringController(
      {} as never,
      prisma as never,
      database as never,
      enabledFlags(),
    );
    await expect(
      inTenant(() => controller.timeline('purchase_1')),
    ).resolves.toEqual({
      eventType: 'Purchase',
      status: 'SENT',
      events: [eventRow],
    });
    await expect(
      inTenant(() => controller.timeline('ghost_1')),
    ).resolves.toEqual({ eventType: null, status: null, events: [] });
    expect(prisma.trackingSnapshot.findFirst).not.toHaveBeenCalled();
  });
});
