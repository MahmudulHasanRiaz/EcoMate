import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  TrackingDispatcherDrizzleRepository,
  trackingDrizzleDispatcher,
  trackingDrizzleEligibilityGate,
} from '../tracking/tracking-dispatcher-drizzle.repository';
import { runWithTenant } from '../tenancy/tenant-context';

/**
 * Packet39-B unit: 'tracking.dispatcher' (18 sites) +
 * 'tracking.eligibility-gate' (1 site) selection + SQL shape.
 * Flag OFF / context-less = Prisma (null); enabled-but-unwired
 * throws; every query carries explicit tenant_id = $1.
 */
const TENANT = '22222222-2222-4222-8222-222222222222';
const flags = (on: boolean) =>
  ({ isClosureEnabled: () => on }) as never;

describe('packet39-B residue selection', () => {
  it('flag OFF and context-less stay Prisma', () => {
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(trackingDrizzleDispatcher({} as never, flags(false))).toBeNull();
      expect(
        trackingDrizzleEligibilityGate({} as never, flags(false)),
      ).toBeNull();
    });
    expect(trackingDrizzleDispatcher({} as never, flags(true))).toBeNull();
    expect(trackingDrizzleDispatcher(undefined, undefined)).toBeNull();
  });

  it('enabled but unwired throws instead of silent Prisma fallback', () => {
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(() => trackingDrizzleDispatcher(undefined, flags(true))).toThrow(
        /tracking\.dispatcher.*not wired/,
      );
      expect(() =>
        trackingDrizzleEligibilityGate(undefined, flags(true)),
      ).toThrow(/tracking\.eligibility-gate.*not wired/);
    });
  });

  it('repository SQL is parameterized with explicit tenant_id', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const database = {
      withTenant: async (
        _t: string,
        fn: (tx: unknown) => Promise<unknown>,
      ) =>
        fn({
          query: async (sql: string, params: unknown[] = []) => {
            queries.push({ sql, params });
            return sql.includes('INSERT INTO "TrackingDispatch"')
              ? [
                  {
                    id: 'd1',
                    status: 'PENDING',
                    attemptCount: 0,
                    pixelId: null,
                    providerEventId: 'ev1',
                  },
                ]
              : [];
          },
        }),
    };
    const repo = new TrackingDispatcherDrizzleRepository(database as never);
    await repo.snapshotById(TENANT, 'snap1');
    await repo.outboxById(TENANT, 'out1');
    const ensured = await repo.ensureDispatchRow(TENANT, {
      snapshotId: 'snap1',
      eventId: 'ev1',
      orderId: null,
      ctxId: null,
      queueJobId: 'q1',
      provider: 'meta',
      destinationId: 'default',
      pixelId: null,
      status: 'PENDING',
      adapterVersion: 1,
      providerApiVersion: 'v1',
      payloadVersion: 1,
      normalizerVersion: 1,
    });
    expect(ensured.created).toBe(true);
    await repo.updateDispatch(TENANT, 'd1', {
      status: 'SENT',
      attemptCount: 1,
      payloadSnapshot: { a: 1 },
      errorMsg: null,
    });
    await repo.updateOutbox(TENANT, 'out1', {
      status: 'PENDING',
      attemptCount: 2,
      nextAttemptAt: new Date('2026-01-01T00:00:00Z'),
      clearLock: true,
      lastError: 'x',
    });
    await repo.appendDispatchEvent(TENANT, {
      snapshotId: 'snap1',
      eventId: 'ev1',
      orderId: null,
      ctxId: null,
      provider: 'meta',
      queueJobId: 'q1',
      fromStatus: 'SENDING',
      toStatus: 'SENT',
      attempt: 1,
      message: null,
    });
    await repo.eligibilityOrder(TENANT, 'ord1');
    for (const q of queries) {
      expect(q.sql).toContain('tenant_id');
      expect(q.params[0]).toBe(TENANT);
      expect(q.sql).not.toContain(TENANT);
      expect(q.sql).not.toMatch(/sql\.raw|\$\{/);
    }
    const insert = queries.find((q) =>
      q.sql.includes('INSERT INTO "TrackingDispatch"'),
    )!;
    expect(insert.sql).toContain(
      'ON CONFLICT ("snapshotId", provider, "destinationId") DO NOTHING',
    );
    const upd = queries.find((q) => q.sql.startsWith('UPDATE "TrackingDispatch"'))!;
    expect(upd.sql).toContain('"payloadSnapshot" = $');
    expect(upd.sql).toContain('::jsonb');
  });

  it('dispatcher service has no unconverted Prisma delegate outside fallbacks', () => {
    const src = readFileSync(
      join(__dirname, '../tracking/tracking-dispatcher.service.ts'),
      'utf8',
    );
    // 12 fallback delegates: snapshot/archive/outbox reads (3),
    // release read+update (2), catch find (1), ensure find+create+
    // winner (3), consolidated dispatch/outbox updates (2),
    // event create (1). All 18 original sites dual-pathed.
    expect(src.match(/this\.prisma\.\w+\.\w+\(/g)).toHaveLength(12);
    expect(src).toContain('trackingDrizzleDispatcher');
  });
});
