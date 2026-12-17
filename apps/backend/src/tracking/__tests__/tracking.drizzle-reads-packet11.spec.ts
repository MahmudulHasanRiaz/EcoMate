import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { IdentityResolutionService } from '../identity-resolution.service';
import { OrderSourcePolicyService } from '../order-source-policy';
import { ReconcilerService } from '../reconciler.service';
import { ReplayService } from '../replay.service';
import { TrackingContextService } from '../tracking-context.service';

/**
 * Packet11-B dual-path reads (25 sites, same 'tracking.reads'
 * closure, flag OFF default): replay list/scan/pre-reads (9),
 * order-source-policy config (2), identity profile lookups (4),
 * context getByCtxId (1), reconciler audit count (1) — purchase
 * reconciliation (8) is covered in tracking.drizzle-reads.spec.
 * Fakes prove selection/SQL/shape only; golden proof lives in
 * test/golden/packet11-tracking.golden.spec.ts.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTERED = {
  'tracking.reads': {
    owner: 'drizzle-migration',
    description: 'Tracking reads',
    expiry: 'Remove at L3.',
  },
};
const flags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  flags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'tracking.reads' });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function makeDatabase(handler: (sql: string, params: unknown[]) => unknown[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return handler(sql, params);
  });
  const withTenant = jest.fn(
    async (_t: string, fn: (tx: { query: typeof query }) => Promise<unknown>) =>
      fn({ query }),
  );
  return { database: { withTenant }, calls, withTenant };
}
const countRow = (n: number) => [{ count: String(n) }];

describe('packet11-B replay reads', () => {
  const prisma = () => ({
    trackingReplayArchive: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn(),
    },
    trackingOutbox: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    trackingSnapshot: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    trackingDispatchEvent: { create: jest.fn().mockResolvedValue({}) },
  });

  it('listDead enabled: SQL shape, Prisma untouched, exact row shape', async () => {
    const p = prisma();
    const { database, calls } = makeDatabase((sql) => {
      if (sql.includes('"TrackingOutbox"'))
        return [{
          id: 'out-1', snapshotId: 'snap-1', lastError: 'boom',
          createdAt: new Date('2026-12-17T10:00:00.000Z'), attemptCount: 3,
        }];
      if (sql.includes('"TrackingSnapshot"'))
        return [{ id: 'snap-1', eventId: 'purchase_1', eventType: 'Purchase' }];
      return [{ snapshotId: 'snap-1', versions: { adapterVersion: 2 } }];
    });
    const svc = new ReplayService(p as never, database as never, enabled());
    await expect(inTenant(() => svc.listDead(10))).resolves.toEqual([{
      id: 'out-1', snapshotId: 'snap-1', eventId: 'purchase_1',
      eventType: 'Purchase', lastError: 'boom',
      createdAt: new Date('2026-12-17T10:00:00.000Z'), attemptCount: 3,
      versions: { adapterVersion: 2 },
    }]);
    expect(p.trackingOutbox.findMany).not.toHaveBeenCalled();
    for (const c of calls) {
      expect(c.sql).toContain('tenant_id = $1');
      expect(c.params[0]).toBe(TENANT_ID);
    }
  });

  it('listDead flag off: Prisma path', async () => {
    const p = prisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new ReplayService(p as never, database as never, flags({}));
    await expect(inTenant(() => svc.listDead())).resolves.toEqual([]);
    expect(p.trackingOutbox.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('replay ghost snapshot: exact 404 message on Drizzle path', async () => {
    const p = prisma();
    const { database } = makeDatabase(() => []);
    const svc = new ReplayService(p as never, database as never, enabled());
    await expect(inTenant(() => svc.replay('snap-ghost'))).rejects.toThrow(
      'Tracking outbox for snapshot snap-ghost not found',
    );
    expect(p.trackingOutbox.update).not.toHaveBeenCalled();
  });

  it('replay DEAD: reads via SQL, reset+audit writes stay Prisma', async () => {
    const p = prisma();
    const { database } = makeDatabase((sql) => {
      if (sql.includes('"TrackingReplayArchive"'))
        return [{
          tenantId: TENANT_ID, id: 'arc-1', snapshotId: 'snap-1',
          eventId: 'purchase_1', eventType: 'Purchase',
          eventTime: '1765965600', archivedPayload: {},
          configSnapshot: {}, versions: {},
          archivedAt: new Date('2026-12-17T10:00:00.000Z'),
        }];
      if (sql.includes('"TrackingOutbox"'))
        return [{
          tenantId: TENANT_ID, id: 'out-1', snapshotId: 'snap-1',
          configSnapshot: { enabledProviders: [] }, status: 'DEAD',
          attemptCount: 5, nextAttemptAt: new Date(), priority: 0,
          lockedAt: null, lockedBy: null, lastError: 'x',
          createdAt: new Date(), publishedAt: null, dispatchedAt: null,
        }];
      return [{
        tenantId: TENANT_ID, id: 'snap-1', eventId: 'purchase_1',
        eventType: 'Purchase', orderId: 'ORD-1', ctxId: null,
        eventTime: '1765965600', actionSource: null, schemaVersion: 1,
        payload: {}, createdAt: new Date(),
      }];
    });
    const svc = new ReplayService(p as never, database as never, enabled());
    await expect(inTenant(() => svc.replay('snap-1'))).resolves.toBe(true);
    expect(p.trackingOutbox.update).toHaveBeenCalledTimes(1);
    expect(p.trackingDispatchEvent.create).toHaveBeenCalledTimes(1);
    expect(p.trackingOutbox.findFirst).not.toHaveBeenCalled();
  });

  it('replayRecoverable scan via SQL; no-identity excluded, no writes', async () => {
    const p = prisma();
    const { database } = makeDatabase((sql) => {
      if (sql.includes('"TrackingOutbox"'))
        return [{ id: 'out-1', snapshotId: 'snap-1' }];
      if (sql.includes('"TrackingSnapshot"'))
        return [{ id: 'snap-1', payload: { customer: {} } }];
      return [];
    });
    const svc = new ReplayService(p as never, database as never, enabled());
    await expect(inTenant(() => svc.replayRecoverable(10))).resolves.toEqual({
      scanned: 1, excludedNoIdentity: 1, replayed: 0, skippedNotDead: 0,
    });
    expect(p.trackingOutbox.findMany).not.toHaveBeenCalled();
  });
});

describe('packet11-B source-policy / identity / context / reconciler', () => {
  it('checkEligibility + getAllSettings via SQL, defaults preserved', async () => {
    const prisma = {
      systemSetting: {
        findFirst: jest.fn(), findMany: jest.fn(), upsert: jest.fn(),
      },
    };
    const { database, calls } = makeDatabase((sql, params) => {
      const keys = params[1] as string[];
      return keys.includes('tracking_send_pos_orders')
        ? [{ key: 'tracking_send_pos_orders', value: 'true' }]
        : [];
    });
    const svc = new OrderSourcePolicyService(
      prisma as never, database as never, enabled(),
    );
    await expect(
      inTenant(() => svc.checkEligibility({ source: 'POS' })),
    ).resolves.toMatchObject({ eligible: true, category: 'POS' });
    const all = await inTenant(() => svc.getAllSettings());
    expect(all.find((r) => r.category === 'POS')?.enabled).toBe(true);
    expect(all.find((r) => r.category === 'DIRECT_WEBSITE')?.enabled).toBe(true);
    expect(all.find((r) => r.category === 'MANUAL')?.enabled).toBe(false);
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
    for (const c of calls) expect(c.sql).toContain('tenant_id = $1');
  });

  it('identity lookups via SQL; ensure/write path untouched', async () => {
    const prisma = {
      customerProfile: { findFirst: jest.fn(), update: jest.fn() },
    };
    const settings = {
      isEnabledOrDefault: jest.fn().mockResolvedValue(true),
    };
    const { database, calls } = makeDatabase((sql) => {
      if (sql.includes('SELECT id FROM')) return [{ id: 'cust-1' }];
      if (sql.includes('SELECT email, phone, name'))
        return [{ email: 'a@example.test', phone: '01700000000', name: 'Rahim Uddin' }];
      if (sql.includes('SELECT id, email'))
        return [{ id: 'cust-1', email: 'a@example.test', phone: '01700000000', name: 'Rahim' }];
      return [{ betterAuthUserId: 'ba-1' }];
    });
    const svc = new IdentityResolutionService(
      prisma as never, settings as never, undefined,
      database as never, enabled(),
    );
    const am = await inTenant(() => svc.resolveAdvancedMatching('ba-1'));
    expect(am.em).toBeTruthy();
    expect(am.ph).toBeTruthy();
    await expect(
      inTenant(() => svc.resolveRawCustomerProfile('ba-1')),
    ).resolves.toEqual({
      id: 'cust-1', email: 'a@example.test', phone: '01700000000', name: 'Rahim',
    });
    // fb lookup: profile read via SQL, central client absent -> undefined
    await expect(
      inTenant(() => svc.resolveFbLoginIdForCustomer('cust-1')),
    ).resolves.toBeUndefined();
    expect(prisma.customerProfile.findFirst).not.toHaveBeenCalled();
    for (const c of calls) {
      expect(c.sql).toContain('tenant_id = $1');
      expect(c.sql).not.toContain('externalId');
    }
  });

  it('context getByCtxId full shape; ghost null', async () => {
    const prisma = { trackingContext: { findFirst: jest.fn() } };
    const at = new Date('2026-12-17T10:00:00.000Z');
    const { database } = makeDatabase((_sql, params) =>
      params[1] === 'ctx-1'
        ? [{
            tenantId: TENANT_ID, id: 'row-1', ctxId: 'ctx-1',
            externalId: 'ext-1', ip: null, userAgent: 'UA', url: null,
            referrer: null, identifiers: { meta: {} },
            firstSeenAt: at, lastSeenAt: at, createdAt: at, updatedAt: at,
          }]
        : [],
    );
    const svc = new TrackingContextService(
      prisma as never, database as never, enabled(),
    );
    const row = await inTenant(() => svc.getByCtxId('ctx-1'));
    expect(Object.keys(row as object)).toEqual([
      'tenantId', 'id', 'ctxId', 'externalId', 'ip', 'userAgent', 'url',
      'referrer', 'identifiers', 'firstSeenAt', 'lastSeenAt',
      'createdAt', 'updatedAt',
    ]);
    await expect(inTenant(() => svc.getByCtxId('ghost'))).resolves.toBeNull();
    expect(prisma.trackingContext.findFirst).not.toHaveBeenCalled();
  });

  it('reconciler audit count via SQL; claim reads stay Prisma', async () => {
    const prisma = {
      trackingOutbox: {
        count: jest.fn().mockResolvedValue(99),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn(),
      },
      trackingDispatch: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn(),
      },
      trackingSnapshot: { findMany: jest.fn() },
      trackingDispatchEvent: { create: jest.fn() },
    };
    const { database, calls } = makeDatabase(() => countRow(2));
    const registry = {
      list: () => [{ id: TENANT_ID, slug: 'test', status: 'ACTIVE' }],
    };
    const svc = new ReconcilerService(
      prisma as never, registry as never, database as never, enabled(),
    );
    await expect(
      svc.reconcile(new Date('2026-12-17T10:00:00.000Z')),
    ).resolves.toEqual({ released: 0, retried: 0 });
    expect(calls[0].sql).toContain(`status = 'PENDING'`);
    expect(calls[0].params).toEqual([TENANT_ID, '2026-12-17T10:00:00.000']);
    expect(prisma.trackingOutbox.count).not.toHaveBeenCalled();
    expect(prisma.trackingOutbox.findMany).toHaveBeenCalledTimes(1);
  });

  it('enabled but unwired: throws, never silent Prisma', async () => {
    const prisma = { trackingContext: { findFirst: jest.fn() } };
    const svc = new TrackingContextService(
      prisma as never, undefined, enabled(),
    );
    await expect(inTenant(() => svc.getByCtxId('ctx-1'))).rejects.toThrow(
      'not wired into TrackingModule',
    );
    expect(prisma.trackingContext.findFirst).not.toHaveBeenCalled();
  });
});
