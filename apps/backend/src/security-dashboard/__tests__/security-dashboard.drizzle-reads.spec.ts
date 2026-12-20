import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DashboardQueryService } from '../services/dashboard-query.service';
import { SecurityDashboardDrizzleRepository } from '../services/security-dashboard-drizzle.repository';

/**
 * Packet12-D dual-path tests, 'security-dashboard.reads': flag
 * selection, explicit tenant_id=$1 (live queries/raw SQL have
 * none), no dedupKey/PII widening. Fakes only — golden is
 * test/golden/packet12d*.spec.ts.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const TS = new Date('2026-12-01T10:00:00.000Z');

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_t: string, _p?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}
const REGISTERED = {
  'security-dashboard.reads': {
    owner: 'drizzle-migration',
    description:
      'Security dashboard reads served by Drizzle instead of Prisma.',
    expiry: 'Remove with the security-dashboard Prisma read path at L3.',
  },
  'security.writes': {
    owner: 'drizzle-migration',
    description: 'packet20e writes (registered here for selection checks).',
    expiry: 'Remove with the Prisma write path at L3.',
  },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'security-dashboard.reads',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('security-dashboard.reads selection', () => {
  it('flag off: Prisma serves, database untouched', async () => {
    const prisma = {
      securityRetentionPolicy: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new DashboardQueryService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => svc.getRetentionConfig());
    expect(prisma.securityRetentionPolicy.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: summary via SQL, tenant_id=$1 on every query', async () => {
    const prisma = { securityEvent: { count: jest.fn() } };
    const { database, query } = makeDatabase([
      [
        {
          totalEvents1h: '2',
          totalEvents24h: '9',
          autoBlocks24h: '1',
          criticalEvents24h: '3',
        },
      ],
      [{ ip: '4', phone: '5' }],
      [{ eventType: 'login_failed', count: 7 }],
    ]);
    const svc = new DashboardQueryService(
      prisma as never,
      database as never,
      enabled(),
    );
    const r = await inTenant(() => svc.getSummary());
    expect(prisma.securityEvent.count).not.toHaveBeenCalled();
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
      expect(call[1]![0]).toBe(TENANT_ID);
    }
    expect(r).toEqual({
      totalEvents1h: 2,
      totalEvents24h: 9,
      activeBlocks: 9,
      autoBlocks24h: 1,
      criticalEvents24h: 3,
      topEventType: { eventType: 'login_failed', count: 7 },
      redisStatus: 'connected',
    });
  });

  it('enabled but no DatabaseService wired: throws, never silent Prisma', async () => {
    const svc = new DashboardQueryService({} as never, undefined, enabled());
    await expect(inTenant(() => svc.getRetentionConfig())).rejects.toThrow(
      /not wired/,
    );
  });

  it('updateRetentionPolicy stays Prisma even when enabled (write)', async () => {
    const prisma = {
      securityRetentionPolicy: {
        upsert: jest.fn().mockResolvedValue({
          id: 'p1',
          category: 'AUTH',
          severity: 'HIGH',
          retentionDays: 30,
          criticalRetentionDays: null,
        }),
      },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new DashboardQueryService(
      prisma as never,
      database as never,
      enabled(),
    );
    await inTenant(() =>
      svc.updateRetentionPolicy('AUTH' as never, 'HIGH' as never, {
        retentionDays: 30,
      }),
    );
    expect(prisma.securityRetentionPolicy.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
});

describe('SecurityDashboardDrizzleRepository SQL shapes', () => {
  it('timeline: cursor tenant-scoped, filters bound, limit pageSize+1', async () => {
    const { database, query } = makeDatabase([
      [{ timestamp: TS }],
      [{ id: 'e1', timestamp: TS }],
      [{ count: '1' }],
    ]);
    const repo = new SecurityDashboardDrizzleRepository(database as never);
    const r = await repo.timeline(TENANT_ID, 50, 'cursor-1', {
      severity: 'HIGH',
      eventType: "x'; DROP TABLE--",
    });
    expect(query.mock.calls[0][0]).toContain('tenant_id = $1 AND id = $2');
    const pageSql = query.mock.calls[1][0] as string;
    expect(pageSql).not.toContain('DROP TABLE');
    expect(pageSql).toContain('severity::text = $2');
    expect(pageSql).toContain('"timestamp" < $4');
    expect(query.mock.calls[1][1]).toEqual([
      TENANT_ID,
      'HIGH',
      "x'; DROP TABLE--",
      TS,
      51,
    ]);
    expect(r.total).toBe(1);
  });

  it('topOffenders: tenant predicate added, actor bound as $4', async () => {
    const { database, query } = makeDatabase([
      [{ actorType: 'IP', actorId: '1.2.3.4', count: 3, lastSeen: 'x' }],
    ]);
    const repo = new SecurityDashboardDrizzleRepository(database as never);
    const since = new Date('2026-12-01T00:00:00Z');
    await repo.topOffenders(TENANT_ID, since, 10, 'IP');
    expect(query.mock.calls[0][0]).toContain('WHERE tenant_id = $1');
    expect(query.mock.calls[0][0]).toContain('"actorType"::text = $4');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, since, 10, 'IP']);
  });

  it('eventDetail selects no dedupKey/tenant columns', async () => {
    const { database, query } = makeDatabase([[{ id: 'e1' }]]);
    const repo = new SecurityDashboardDrizzleRepository(database as never);
    await repo.eventDetail(TENANT_ID, 'e1');
    const sql = query.mock.calls[0][0] as string;
    expect(sql).not.toContain('dedupKey');
    expect(sql).toContain('WHERE tenant_id = $1 AND id = $2');
  });

  it('trends daily: date rebuilt as UTC-midnight Date', async () => {
    const { database } = makeDatabase([
      [
        {
          bucket: '2026-12-01',
          eventType: 'x',
          severity: 'LOW',
          category: 'AUTH',
          count: 2,
        },
      ],
    ]);
    const repo = new SecurityDashboardDrizzleRepository(database as never);
    const rows = await repo.trends(TENANT_ID, 'daily', TS, TS);
    expect((rows[0].bucket as Date).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
  });
});
